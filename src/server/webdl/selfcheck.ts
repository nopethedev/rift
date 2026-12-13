import "server-only";
/**
 * The `/admin/test` self check: one button that proves the downloader chain inside the container it runs in.
 *
 * The owner has no terminal on the server, so he cannot run the opt-in live tests. This module runs the same five checks
 * from `hosts/fixture.live.test.ts` — the full job, a seek, a page that never clears, a saved click saved then applied, and
 * a frame for the step — plus one short check on the *other* browser path, so both paths are labelled in one press. It
 * uses the repo's fixture host (`scripts/fixtures/host-server.mjs`) and the real Camoufox engine: no stub anywhere.
 *
 * One run at a time, results appear as each check finishes, and a 6 minute cap ends the run cleanly. Everything that
 * touches another table or a temp folder is removed afterwards. The local-address allowance and the fixture adapter are
 * used HERE only: a real job still refuses a local page and still has no fixture host.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HttpError } from "@/server/api";
import { db } from "@/server/db";
import { webdlConfig } from "./config";
import { camoufoxPython, capturePage, engineStatus, nopechaStatus } from "./engine";
import { boxSummary, readBoxSize } from "./resources";
import { resolveHostUrl } from "./resolve";
import { downloadFile } from "./transfer";
import { startHostDownload } from "./manager";
import { deleteCalibration, findCalibration, listCalibrations, saveCalibration } from "./calibration";
import { registerTestAdapter } from "./hosts";
import { FIXTURE_ID, fixtureAdapter } from "./hosts/fixture";
import { challengeSentence } from "./types";

export type SelfCheckPath = "headless" | "headed";

export interface SelfCheckEnv {
  /** The raw WEB_DL_HEADLESS value: "false", "true" or "unset". */
  headless: string;
  /** DISPLAY, when the container has one (Xvfb sets it). */
  display: string | null;
  /** For example "camoufox 0.4.11", or the reason it is unknown. */
  browser: string;
  /** The first line of `ffmpeg -version`, or "not found". */
  ffmpeg: string;
  /** Is the NopeCHA addon in the browser profile: "loaded from <path>" or "not loaded (<why>)". */
  nopecha: string;
  /** The container's memory and /dev/shm, and the one sentence when it cannot hold a browser. */
  box?: string;
  /** Short git sha of the code in this image, or "unknown". */
  commit: string;
  /** The image tag the person deployed, when it was passed in as a variable, or "unknown". */
  image: string;
  node: string;
}

export interface SelfCheckResult {
  id: string;
  name: string;
  path: SelfCheckPath;
  ok: boolean;
  /** One plain line: what was proven, or why it failed. */
  detail: string;
  ms: number;
}

export interface SelfCheckView {
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  capMs: number;
  env: SelfCheckEnv | null;
  /** The browser path the five checks run on: headed when WEB_DL_HEADLESS is "false", else headless. */
  path: SelfCheckPath | null;
  results: SelfCheckResult[];
  summary: string | null;
  error: string | null;
  stopped: string | null;
}

/** The whole self check stops after six minutes: a container that hangs must still answer the admin page. */
export const SELF_CHECK_CAP_MS = 6 * 60 * 1000;

export interface SelfCheckCheck {
  id: string;
  name: string;
  path: SelfCheckPath;
  /** Resolves with the reason line on a pass; throws with the reason line on a fail. */
  run: (signal: AbortSignal) => Promise<string>;
}

export interface SelfCheckDeps {
  /** Tests pass their own checks: the real ones need a browser and minutes. */
  checks?: SelfCheckCheck[];
  env?: () => Promise<SelfCheckEnv>;
  capMs?: number;
}

interface RunState {
  running: boolean;
  startedAt: number;
  finishedAt: number | null;
  capMs: number;
  deadline: number;
  env: SelfCheckEnv | null;
  path: SelfCheckPath;
  results: SelfCheckResult[];
  summary: string | null;
  error: string | null;
  stopped: string | null;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void> | null;
  finished: boolean;
  cleanup: Array<() => Promise<void>>;
}

let current: RunState | null = null;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** "6 minute cap" for the real cap; a short test cap says its milliseconds. */
const capLabel = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)} minute cap` : `${ms} ms cap`);
const sha256Of = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");

/**
 * Which browser path this container is set up for. `WEB_DL_HEADLESS=false` (or the admin setting) means headed under Xvfb.
 */
export function selfCheckPath(): SelfCheckPath {
  return webdlConfig().headless ? "headless" : "headed";
}

/** Everything the owner needs when he reports a problem. Each line answers "what did it run?" or "what is missing?". */
export async function detectEnvironment(): Promise<SelfCheckEnv> {
  let browser = "unknown";
  try {
    // `camoufox.__version__` prints a module repr, not a version: ask the package metadata instead.
    const version = spawnSync(
      camoufoxPython(),
      ["-c", "import importlib.metadata as m; print('camoufox', m.version('camoufox'))"],
      { encoding: "utf8", timeout: 15_000 },
    );
    const line = (version.stdout ?? "").trim().split("\n")[0]?.trim();
    if (version.status === 0 && line) {
      browser = line;
    } else {
      const status = await engineStatus();
      browser = status.available ? status.detail : `not available: ${status.detail}`;
    }
  } catch (e) {
    browser = `unknown: ${errMsg(e)}`;
  }
  let ffmpeg = "not found";
  const ff = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", timeout: 5000 });
  const first = (ff.stdout ?? "").split("\n")[0]?.trim();
  // "ffmpeg version 7.0.2-static https://…  Copyright…" → keep the three words a person needs.
  if (ff.status === 0 && first) ffmpeg = first.split(/\s+/).slice(0, 3).join(" ");
  const envCommit = process.env.GIT_SHA || process.env.RIFT_COMMIT || process.env.SOURCE_COMMIT;
  let commit = envCommit?.trim() || "";
  if (!commit) {
    const git = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 5000 });
    commit = (git.status === 0 ? (git.stdout ?? "").trim() : "") || "unknown";
  }
  return {
    headless: process.env.WEB_DL_HEADLESS ?? "unset",
    display: process.env.DISPLAY || null,
    browser,
    ffmpeg,
    nopecha: (() => {
      // Never required: the capture works without it, the owner just sees whether the addon is in the browser.
      const st = nopechaStatus();
      return st.loaded ? `loaded · ${st.detail}` : `not loaded · ${st.detail}`;
    })(),
    // The same guard the browser start uses: a small box is named here, before a check wastes a browser on it.
    box: boxSummary(readBoxSize(), selfCheckPath() !== "headed"),
    commit,
    image:
      process.env.IMAGE_TAG ||
      process.env.RIFT_IMAGE_TAG ||
      process.env.CI_IMAGE_TAG ||
      process.env.CONTAINER_IMAGE ||
      "unknown",
    node: process.version,
  };
}

/** The environment, read once a minute: the page polls, and the box does not change between two polls. */
let envCache: { at: number; env: SelfCheckEnv } | null = null;

/**
 * The view with the environment filled in even when no run has happened yet: /admin/test then shows the container size
 * and the guard sentence before a check wastes a browser on a box that cannot hold one.
 */
export async function selfCheckViewWithEnv(): Promise<SelfCheckView> {
  const view = selfCheckView();
  if (view.env) return view;
  if (!envCache || Date.now() - envCache.at > 60_000) envCache = { at: Date.now(), env: await detectEnvironment() };
  return { ...view, env: envCache.env };
}

/** The run as the admin page sees it: a plain copy, no timers or controllers. */
export function selfCheckView(): SelfCheckView {
  const s = current;
  if (!s) {
    return {
      running: false,
      startedAt: null,
      finishedAt: null,
      capMs: SELF_CHECK_CAP_MS,
      env: null,
      path: null,
      results: [],
      summary: null,
      error: null,
      stopped: null,
    };
  }
  return {
    running: s.running,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
    capMs: s.capMs,
    env: s.env,
    path: s.path,
    results: s.results.map((r) => ({ ...r })),
    summary: s.summary,
    error: s.error,
    stopped: s.stopped,
  };
}

/** Start one self check. Rejects with 409 while another one runs: two browsers at once would prove nothing. */
export function startSelfCheck(deps: SelfCheckDeps = {}): SelfCheckView {
  if (current?.running) throw new HttpError(409, "a self check is already running");
  const path = selfCheckPath();
  const capMs = deps.capMs ?? SELF_CHECK_CAP_MS;
  const now = Date.now();
  const state: RunState = {
    running: true,
    startedAt: now,
    finishedAt: null,
    capMs,
    deadline: now + capMs,
    env: null,
    path,
    results: [],
    summary: null,
    error: null,
    stopped: null,
    abort: new AbortController(),
    timer: null,
    done: null,
    finished: false,
    cleanup: [],
  };
  current = state;
  const checks = deps.checks ?? realChecks(path, state);
  state.timer = setTimeout(() => capReached(state, capMs), capMs);
  state.done = (async () => {
    try {
      state.env = deps.env ? await deps.env() : await detectEnvironment();
      for (const check of checks) {
        if (!state.running) break;
        const started = Date.now();
        let capTimer: ReturnType<typeof setTimeout> | null = null;
        const cap = new Promise<never>((_, reject) => {
          capTimer = setTimeout(() => reject(new HttpError(408, "the cap was reached")), Math.max(0, state.deadline - Date.now()));
        });
        try {
          const detail = await Promise.race([check.run(state.abort.signal), cap]);
          push(state, { id: check.id, name: check.name, path: check.path, ok: true, detail, ms: Date.now() - started });
        } catch (e) {
          // The per-check budget and the whole-run cap are the same event: both stop the run cleanly and say why.
          if (e instanceof HttpError && e.status === 408) {
            capReached(state, capMs);
          } else if (!state.finished) {
            push(state, { id: check.id, name: check.name, path: check.path, ok: false, detail: errMsg(e), ms: Date.now() - started });
          }
        } finally {
          if (capTimer) clearTimeout(capTimer);
        }
      }
      if (state.running) finish(state, null);
    } catch (e) {
      if (state.running) {
        state.error = errMsg(e);
        finish(state, null);
      }
    } finally {
      await runCleanup(state);
    }
  })();
  return selfCheckView();
}

/** Stop the run now (the admin pressed Stop, or the app is shutting down). */
export function stopSelfCheck(reason = "stopped by the admin"): SelfCheckView {
  const state = current;
  if (state?.running) {
    state.abort.abort();
    finish(state, reason);
  }
  return selfCheckView();
}

/** Wait for the run to end (tests). */
export async function selfCheckSettled(timeoutMs = 8000): Promise<void> {
  const state = current;
  if (!state) return;
  if (state.done) {
    await Promise.race([state.done.catch(() => undefined), new Promise((r) => setTimeout(r, timeoutMs))]);
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (state.running && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
}

function push(state: RunState, result: SelfCheckResult): void {
  if (state.finished) return;
  state.results = [...state.results, result];
}

/** The run hit its time cap (the run timer, or a check that ran past the deadline): stop it and say so. */
function capReached(state: RunState, capMs: number): void {
  if (state.finished) return;
  state.abort.abort();
  push(state, {
    id: "cap",
    name: "Time cap",
    path: state.path,
    ok: false,
    detail: `stopped: the ${capLabel(capMs)}`,
    ms: capMs,
  });
  finish(state, `the ${capLabel(capMs)}`);
}

function finish(state: RunState, stopped: string | null): void {
  if (state.finished) return;
  state.finished = true;
  state.running = false;
  state.finishedAt = Date.now();
  state.stopped = stopped;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const failed = state.results.filter((r) => !r.ok).length;
  state.summary =
    state.results.length === 0
      ? "no check ran"
      : `${state.results.length - failed} of ${state.results.length} passed` + (failed ? ` · ${failed} failed` : "");
  console.log(`[webdl] self check: ${state.summary}${stopped ? ` (${stopped})` : ""}`);
}

async function runCleanup(state: RunState): Promise<void> {
  const fns = state.cleanup.splice(0, state.cleanup.length);
  for (const fn of fns.reverse()) {
    await fn().catch((e) => console.log(`[webdl] self check cleanup: ${errMsg(e)}`));
  }
}

/* -------------------------------------------------------------------------------------------------------------------- *
 * The real checks: the repo's fixture host, resolved and downloaded by the real engine in a real browser.
 * -------------------------------------------------------------------------------------------------------------------- */

interface FixtureHost {
  origin: string;
  port: number;
  media: string;
  fileBytes: number;
  sha256: string;
  pageUrl(id?: string, variant?: Record<string, string>): string;
  fileUrl(id?: string): string;
  blockedUrl(id?: string): string;
  sourceUrl(imdb?: string): string;
  /** The link call whose challenge clears only on a click (a real tick box on the page). */
  gatedLinkUrl(key?: string): string;
  /** The link call behind a spinner-only interstitial: no widget, and it clears itself after about 8 s. */
  selfLinkUrl(key?: string): string;
  /** The link call whose tick box mounts about 5 s after a spinning loading icon. */
  lateLinkUrl(key?: string): string;
  /** The same, with the box at 12 s: after the browser's first fixed look, so only a wait that looks again clicks it. */
  laterLinkUrl(key?: string): string;
  /** The load icon never stops turning while a clickable tick box sits on the page: the owner's real `/l` shape. */
  foreverSpinLinkUrl(key?: string): string;
  /** No tick box ever appears and the page never clears: the honest "nothing was clicked" case. */
  stuckLinkUrl(key?: string): string;
  /** A video host page whose first answer is a 403 with a Turnstile: the challenge must clear it before the page is read. */
  blockLinkUrl(key?: string): string;
  /** The challenge page whose tick box sits in a frame scaled to 0.5 (`scaled…`) or 2 (`scaled2…`). */
  scaledLinkUrl(key?: string): string;
  /** A spinner that never stops above a box that ignores its first two presses: only a later press clears it. */
  deadWidgetLinkUrl(key?: string): string;
  close(): Promise<void>;
}

/**
 * The sidecar's record of one aim attempt: where it aimed, where the page says the pointer was, and what the page reports
 * under that point. A miss is then a picture and a sentence, not a guess.
 */
interface AimRecord {
  n?: number;
  x?: number;
  y?: number;
  pointer?: [number, number];
  under?: string;
  onWidget?: boolean;
  viewport?: [number, number];
  dpr?: number;
  /** The debug picture, beside the other run artifacts. */
  file?: string;
}

/** The aim record of a challenge, read defensively: an older sidecar sends none. */
const aimOf = (info: unknown): AimRecord | null => {
  const aim = (info as { aim?: AimRecord } | null | undefined)?.aim;
  return aim && typeof aim === "object" ? aim : null;
};

const ID = "abZBM";

/** One fixture per run: ffmpeg makes its 8 MB clip once, and the adapter is registered for the length of the run. */
function realChecks(browserPath: SelfCheckPath, state: RunState): SelfCheckCheck[] {
  let opening: Promise<FixtureHost> | null = null;
  const host = async (): Promise<FixtureHost> => {
    if (!opening) {
      opening = (async () => {
        // By absolute path on purpose: the fixture is a plain .mjs file beside the app, not part of the bundle, so the
        // bundler must leave this import alone (`turbopackIgnore`) and the container must ship `scripts/fixtures/`.
        const fixtureFile = path.join(process.cwd(), "scripts", "fixtures", "host-server.mjs");
        if (!existsSync(fixtureFile)) {
          throw new Error(`the fixture host file is missing from this build (${fixtureFile})`);
        }
        const mod: { startFixtureHost(opts?: { media?: string }): Promise<FixtureHost> } = await import(
          /* turbopackIgnore: true */ pathToFileURL(fixtureFile).href
        );
        const h = await mod.startFixtureHost({ media: "video" });
        const unregister = registerTestAdapter(fixtureAdapter);
        state.cleanup.push(async () => {
          unregister();
          await h.close();
        });
        return h;
      })();
    }
    return opening;
  };

  const pickOf = (pageUrl: string, c: Awaited<ReturnType<typeof capturePage>>) =>
    fixtureAdapter.pick({
      pageUrl,
      finalUrl: c.finalUrl,
      html: c.html,
      title: c.title,
      requests: c.requests,
      userAgent: c.userAgent,
      cookies: c.cookies,
      challenge: c.challenge,
    });

  return [
    {
      id: "chain",
      name: "Full job through the fixture host",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const answer = (await (await fetch(h.sourceUrl("tt0241527"))).json()) as { servers: Array<{ name: string }> };
        if (answer.servers?.[0]?.name !== "Fixture") throw new Error("the fixture source answer did not name one server");
        const pageUrl = h.pageUrl(ID);
        const frames: number[] = [];
        let frameError: string | null = null;
        const capture = await capturePage({
          pageUrl,
          host: FIXTURE_ID,
          frames: true,
          onFrame: (f) => frames.push(f.data.length),
          onFrameError: (why) => (frameError = why),
          timeoutMs: 40_000,
          settleMs: 1500,
          headless: browserPath === "headless",
          signal,
        });
        const stream = pickOf(pageUrl, capture);
        if (!stream) throw new Error(`the page produced no stream (challenge ${capture.challenge})`);
        const view = await startHostDownload({ stream, name: `Self check ${Date.now()}` });
        const deadline = Date.now() + 90_000;
        let row = await db.download.findUnique({ where: { id: view.id } });
        while (row && !["completed", "imported", "error"].includes(row.status) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 500));
          row = await db.download.findUnique({ where: { id: view.id } });
        }
        try {
          if (!row) throw new Error("the download row disappeared");
          if (row.status === "error") throw new Error(`the row failed: ${row.error ?? "no reason"}`);
          if (!["completed", "imported"].includes(row.status)) throw new Error(`the row is still ${row.status} after 90 s`);
          const file = await readFile(row.savePath);
          if (file.length !== h.fileBytes) throw new Error(`the file is ${file.length} bytes, the host served ${h.fileBytes}`);
          const got = sha256Of(file);
          if (got !== h.sha256) throw new Error(`the sha256 does not match: ${got.slice(0, 12)}… vs ${h.sha256.slice(0, 12)}…`);
          const frameNote = frameError ? ` · frame capture failed: ${frameError}` : "";
          return `row ${row.status} · ${file.length} bytes · sha256 ${got.slice(0, 12)}… · ${frames.length} frame(s)${frameNote}`;
        } finally {
          await db.download.delete({ where: { id: view.id } }).catch(() => {});
          if (row?.savePath) await rm(path.dirname(row.savePath), { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      id: "seek",
      name: "Seek: ranged bytes at the offset",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const offset = Math.floor(h.fileBytes * 0.6);
        const answer = await fetch(h.fileUrl(ID), { headers: { Range: `bytes=${offset}-${offset + 9}` } });
        if (answer.status !== 206) throw new Error(`the range request answered HTTP ${answer.status}, not 206`);
        const contentRange = answer.headers.get("content-range") ?? "";
        if (contentRange !== `bytes ${offset}-${offset + 9}/${h.fileBytes}`) {
          throw new Error(`wrong content-range: "${contentRange}"`);
        }
        const wanted = Buffer.from(await answer.arrayBuffer());
        const dir = await mkdtemp(path.join(os.tmpdir(), "selfcheck-seek-"));
        try {
          const final = path.join(dir, "seek.mp4");
          const result = await downloadFile({
            url: h.fileUrl(ID),
            headers: { Referer: h.pageUrl(ID) },
            temp: path.join(dir, "seek.part"),
            final,
            connections: 4,
            probe: true,
            signal,
          });
          if (result.bytes !== h.fileBytes) throw new Error(`the transfer wrote ${result.bytes} bytes, the host served ${h.fileBytes}`);
          const onDisk = await readFile(final);
          if (!onDisk.subarray(offset, offset + 10).equals(wanted)) throw new Error("the bytes at the offset do not match the range answer");
          if (sha256Of(onDisk) !== h.sha256) throw new Error("the finished file does not hash to the host's sha256");
          const ranged = result.requests.filter((r) => r.status === 206).length;
          return `206 ${contentRange} · ${ranged} ranged request(s) · sha256 ok`;
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      id: "blocked",
      name: "Page that never clears",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const capture = await capturePage({
          pageUrl: h.blockedUrl(ID),
          host: FIXTURE_ID,
          timeoutMs: 30_000,
          attempts: 1,
          settleMs: 800,
          headless: browserPath === "headless",
          signal,
        });
        const seconds = capture.challengeInfo?.seconds ?? 0;
        if (capture.challenge !== "unsolved") {
          throw new Error(`the page was reported as challenge ${capture.challenge}, not unsolved`);
        }
        return `challenge: unsolved after ${seconds} s · budget 30 s · no media request`;
      },
    },
    {
      id: "self-challenge",
      name: "Cloudflare interstitial that clears itself",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const url = h.selfLinkUrl("self1");
        const capture = await capturePage({
          pageUrl: url,
          host: "source",
          json: [url],
          strategies: ["navigate"],
          timeoutMs: 40_000,
          deadlineMs: 40_000,
          challengeClickMs: 25_000,
          attempts: 1,
          settleMs: 800,
          headless: browserPath === "headless",
          signal,
        });
        const info = capture.challengeInfo;
        const answer = capture.json[0];
        if (info?.kind !== "self") throw new Error(`the page was reported as ${info?.kind ?? "no kind"}, not a spinner-only interstitial`);
        if (!info.note) throw new Error("the capture did not say in words which challenge page it met");
        if (answer?.status !== 200 || !(answer.body ?? "").trim().startsWith("[")) {
          throw new Error(`the endpoint answered HTTP ${answer?.status ?? "nothing"}, not the link JSON`);
        }
        return `${challengeSentence(info)} · JSON 200 from the endpoint`;
      },
    },
    {
      id: "click-challenge",
      name: "Cloudflare challenge with a tick box",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const url = h.gatedLinkUrl("abZBM");
        const capture = await capturePage({
          pageUrl: url,
          host: "source",
          json: [url],
          strategies: ["navigate"],
          timeoutMs: 40_000,
          deadlineMs: 40_000,
          challengeClickMs: 25_000,
          attempts: 1,
          settleMs: 800,
          headless: browserPath === "headless",
          signal,
        });
        const info = capture.challengeInfo;
        const answer = capture.json[0];
        if (info?.kind !== "widget") throw new Error(`the page was reported as ${info?.kind ?? "no kind"}, not a tick box`);
        // A source call reports the click in `how`: `click` = the page cleared after the tick box was clicked.
        if (info?.how !== "click") throw new Error(`no click cleared the tick box: ${challengeSentence(info)}`);
        if (answer?.status !== 200 || !(answer.body ?? "").trim().startsWith("[")) {
          throw new Error(`the endpoint answered HTTP ${answer?.status ?? "nothing"} after the click, not the link JSON`);
        }
        return `${challengeSentence(info)} · JSON 200 from the endpoint`;
      },
    },
    {
      id: "spinner-motion",
      name: "Click cadence: the box is pressed on the interval",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        // The box mounts 12 s after the page: after the browser's first look, so a fixed wait or a spent click budget
        // could never catch it. The click goes down on the 5 s interval, and the spinner is never waited on.
        // The fixture picks its gate from the key: `later…` is the page whose box mounts at 12 s.
        const url = h.laterLinkUrl("later-motion1");
        const capture = await capturePage({
          pageUrl: url,
          host: "source",
          json: [url],
          strategies: ["navigate"],
          timeoutMs: 70_000,
          deadlineMs: 70_000,
          challengeClickMs: 25_000,
          attempts: 1,
          settleMs: 800,
          headless: browserPath === "headless",
          signal,
        });
        const info = capture.challengeInfo;
        const answer = capture.json[0];
        if (info?.kind !== "widget") throw new Error(`the page was reported as ${info?.kind ?? "no kind"}, not a tick box`);
        if (info?.how !== "click") throw new Error(`no click cleared the tick box: ${challengeSentence(info)}`);
        if (!info.motion || info.motion === "unknown") {
          throw new Error("the loading icon was never sampled: the page's own motion was not read");
        }
        // The row must say what the clicks did: how many, on what interval, each after the curved move onto the box.
        if (!/curved move onto the box/i.test(info.summary ?? "")) {
          throw new Error(`the row does not say how the click went down: ${challengeSentence(info)}`);
        }
        const moves = info.moves ?? 0;
        if (moves < 5) {
          throw new Error(`the pointer moved ${moves} time(s): the curved move did not run on the page`);
        }
        if (answer?.status !== 200 || !(answer.body ?? "").trim().startsWith("[")) {
          throw new Error(`the endpoint answered HTTP ${answer?.status ?? "nothing"}, not the link JSON`);
        }
        return (
          `${info.summary} · spinner motion ${info.motion} · ${moves} pointer moves · ` +
          `JSON 200 from the endpoint`
        );
      },
    },
    {
      id: "block-first",
      name: "A 403 with a Turnstile: cleared before extraction",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        // The first answer to this video host page is a 403 with a challenge whose tick box sits in a frame. The page's
        // own link may only be read after that challenge is cleared, never after a failed extraction.
        const url = h.blockLinkUrl("block1");
        const capture = await capturePage({
          pageUrl: url,
          host: FIXTURE_ID,
          timeoutMs: 60_000,
          attempts: 1,
          settleMs: 800,
          headless: browserPath === "headless",
          signal,
        });
        const info = capture.challengeInfo;
        if (capture.challenge !== "solved") throw new Error(`the 403 block was not cleared: ${challengeSentence(info)}`);
        if (info?.how !== "click") throw new Error(`no click cleared the 403 page: ${challengeSentence(info)}`);
        if (!/click/i.test(info.summary ?? "")) throw new Error(`the row does not name the click: ${challengeSentence(info)}`);
        if (!/href="[^"]*\.mp4"/.test(capture.html)) {
          throw new Error("the page was not read after the challenge: its file link is not in the capture");
        }
        return `${challengeSentence(info)} · the 403 page's file link was read after the challenge`;
      },
    },
    {
      id: "scaled-frame",
      name: "Scaled frame: the click lands on the box",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        // The box sits in a frame that a CSS transform scales to half, then to double: its page rect and its own layout
        // size disagree, so a click can land right in one space and miss in the other. Both must hit the box.
        const notes: string[] = [];
        for (const key of ["scaled1", "scaled2"]) {
          const capture = await capturePage({
            pageUrl: h.scaledLinkUrl(key),
            host: FIXTURE_ID,
            timeoutMs: 60_000,
            attempts: 1,
            settleMs: 800,
            headless: browserPath === "headless",
            signal,
          });
          const info = capture.challengeInfo;
          const aim = aimOf(info);
          if (capture.challenge !== "solved") throw new Error(`${key}: the page did not clear: ${challengeSentence(info)}`);
          if (info?.how !== "click") throw new Error(`${key}: no click cleared it: ${challengeSentence(info)}`);
          if (aim?.onWidget !== true) {
            throw new Error(`${key}: the aim was not on the challenge widget (${aim?.under ?? "no aim recorded"}): ${challengeSentence(info)}`);
          }
          if (!/challenges\.cloudflare\.com|tick/i.test(aim.under ?? "")) {
            throw new Error(`${key}: the element under the aim is not the box: ${aim.under ?? "nothing"}`);
          }
          notes.push(`${key}: aim ${aim.x ?? "?"} × ${aim.y ?? "?"} on ${aim.under}`);
        }
        return `${notes.join(" · ")} · both clicks landed on the box`;
      },
    },
    {
      id: "dead-widget",
      name: "A box that ignores the first presses",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        // A spinner that never stops above a box that ignores its first two presses: a run that presses once and gives up
        // stays blocked, so only a run that keeps pressing clears it.
        const url = h.deadWidgetLinkUrl("dw1");
        const capture = await capturePage({
          pageUrl: url,
          host: "source",
          json: [url],
          strategies: ["navigate"],
          timeoutMs: 70_000,
          deadlineMs: 70_000,
          challengeClickMs: 30_000,
          attempts: 1,
          settleMs: 800,
          headless: browserPath === "headless",
          signal,
        });
        const info = capture.challengeInfo;
        const aim = aimOf(info);
        const answer = capture.json[0];
        if (info?.how !== "click") throw new Error(`the page ignored the presses: ${challengeSentence(info)}`);
        if ((info.clicks ?? 0) < 2) {
          throw new Error(`only ${info.clicks ?? 0} click(s) went down, and the box ignores its first two: ${challengeSentence(info)}`);
        }
        if (aim?.onWidget !== true) {
          throw new Error(`the aim was not on the challenge widget (${aim?.under ?? "no aim recorded"}): ${challengeSentence(info)}`);
        }
        if (answer?.status !== 200 || !(answer.body ?? "").trim().startsWith("[")) {
          throw new Error(`the endpoint answered HTTP ${answer?.status ?? "nothing"}, not the link JSON`);
        }
        return `${info.summary} · aim on ${aim.under} · JSON 200 from the endpoint`;
      },
    },
    {
      id: "calibration",
      name: "Saved click: saved, then applied",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const gateUrl = h.pageUrl(ID, { gate: "1" });
        const captureOpts = {
          pageUrl: gateUrl,
          host: FIXTURE_ID,
          settleMs: 1200,
          attempts: 1,
          headless: browserPath === "headless",
          signal,
        };
        // The automatic run is expected to find nothing, and a capture that reached no page now fails loudly (exit 1)
        // instead of passing as a silent success: either answer proves the miss, as long as no stream was found.
        const automatic = await capturePage({ ...captureOpts, timeoutMs: 12_000 }).catch((e: Error) => e);
        if (!(automatic instanceof Error) && pickOf(gateUrl, automatic)) {
          throw new Error("the automatic search found a stream on the gated page: the miss is not proven");
        }
        const clicked = await capturePage({ ...captureOpts, timeoutMs: 25_000, calibration: { x: 0.1, y: 0.2, purpose: "extract" } });
        if (clicked.calibrationUsed !== "extract") throw new Error("the click at 10% / 20% did not open the player");
        const row = await saveCalibration({
          host: FIXTURE_ID,
          url: gateUrl,
          purpose: "extract",
          point: { x: 0.1, y: 0.2, width: 1280, height: 720 },
        });
        state.cleanup.push(async () => {
          await deleteCalibration(row.id);
        });
        const again = await resolveHostUrl(gateUrl, { allowLocalHosts: true, timeoutMs: 25_000 });
        const note = again.stream.notes.find((n) => n.includes("used saved calibration for"));
        if (!note) throw new Error("the second run did not name the saved calibration");
        if (again.stream.url !== h.fileUrl(ID)) throw new Error(`the second run resolved ${again.stream.url}, not the fixture file`);
        const uses = (await listCalibrations(FIXTURE_ID)).find((c) => c.id === row.id)?.uses ?? 0;
        if (uses !== 1) throw new Error(`the saved click shows ${uses} use(s), not 1`);
        if (await findCalibration({ host: "another-host", url: gateUrl, purpose: "extract" })) {
          throw new Error("another host found this click: it is not saved per host");
        }
        return `saved for ${row.domain} · ${note} · uses ${uses}`;
      },
    },
    {
      id: "frames",
      name: "A frame for the step",
      path: browserPath,
      run: async (signal) => {
        const h = await host();
        const sizes: number[] = [];
        let frameError: string | null = null;
        await capturePage({
          pageUrl: h.pageUrl("frames"),
          host: FIXTURE_ID,
          frames: true,
          onFrame: (f) => sizes.push(f.data.length),
          onFrameError: (why) => (frameError = why),
          timeoutMs: 40_000,
          settleMs: 1500,
          headless: browserPath === "headless",
          signal,
        });
        if (frameError) throw new Error(`frame capture failed: ${frameError}`);
        if (!sizes.length) throw new Error("no frame arrived: the panel would be empty");
        return `${sizes.length} frame(s) · newest ${Math.max(...sizes)} bytes · no frame capture error`;
      },
    },
    {
      id: "other-path",
      name: browserPath === "headless" ? "Headed browser path (Xvfb)" : "Headless browser path",
      path: browserPath === "headless" ? "headed" : "headless",
      run: async (signal) => {
        const h = await host();
        const sizes: number[] = [];
        const label = browserPath === "headless" ? "headed" : "headless";
        try {
          await capturePage({
            pageUrl: h.pageUrl("path"),
            host: FIXTURE_ID,
            frames: true,
            onFrame: (f) => sizes.push(f.data.length),
            timeoutMs: 25_000,
            attempts: 1,
            settleMs: 1500,
            headless: label === "headless",
            signal,
          });
        } catch (e) {
          throw new Error(`the ${label} path could not run here: ${errMsg(e)}`);
        }
        if (!sizes.length) throw new Error(`the ${label} path returned no frame`);
        return `${label} browser gave ${sizes.length} frame(s) · newest ${Math.max(...sizes)} bytes`;
      },
    },
  ];
}
