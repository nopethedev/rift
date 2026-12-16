/**
 * The admin "Test mode" run: ask the real source for Harry Potter (or whatever id is given), pick the first server a host
 * adapter handles, open that host page in Camoufox while streaming frames to the admin, capture the real media URL, probe
 * it with a ranged request, and show the headers needed to replay it.
 *
 * One run at a time, admin only, 3 minute hard limit, and every step has its own state and a plain reason when it fails.
 * Frames live in memory only and are dropped when the run ends (the last one stays on screen).
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { HttpError } from "@/server/api";
import { adapterForSourceName, findAdapter, mapSourceServers } from "./hosts";
import { capturePage, type CaptureResult } from "./engine";
import { assertPublicUrl } from "./resolve";
import { clearanceStatus, getClearance } from "./clearance";
import { calibrationPurposeFor, findCalibration, markCalibrationUsed } from "./calibration";
import type { FrameSink } from "./types";
import {
  notReachedReason,
  runWithConcurrency,
  stoppedByChallengeReason,
  summarizeRows,
  testConcurrency,
  waitingReason,
} from "./concurrency";
import { primesrcLinkUrl, primesrcProvider, primesrcSearchUrl } from "./sources/primesrc";
import { describeRequestFailure } from "./sources/errors";
import { cfsolveStatusLine } from "./sources/cfsolve";
import { lookupRouteLabel, lookupServers, SOURCE_ROUTES, type SourceServer } from "./sources/types";
import {
  WebdlError,
  challengeSentence,
  isWebdlError,
  type ChallengeInfo,
  type HostAdapter,
  type ResolvedStream,
} from "./types";
import {
  defaultStore,
  fmtAge,
  getEntry,
  keys,
  putEntry,
  redactedForLog,
  ttlFor,
  type CacheStore,
  type CachedLink,
} from "./cache";

/** `info` = nothing to prove here (for example: no clearance cookie saved). */
export type StepState = "pending" | "running" | "pass" | "fail" | "info";

export interface StepView {
  id: string;
  title: string;
  state: StepState;
  /** One line: what happened, in plain words. */
  detail: string;
  /** `hit` / `miss` for a cached lookup, null when the step is not cached. */
  cache: "hit" | "miss" | null;
}

/** One server of the source list, and what happened when the test tried it. */
/**
 * One row of the table, with its own state. Only `failed` means the try ended with an error; a row that has not started
 * yet is `pending`, and a row with a browser open is `running`. The page draws the badge from this field alone.
 */
export interface ServerTry {
  name: string;
  adapter: string | null;
  outcome: "pending" | "running" | "resolved" | "failed";
  reason: string;
  mediaHost: string | null;
  /** The host page this row opened (a `calibrate` action needs it). */
  pageUrl: string | null;
  /** What a manual click would be for: `challenge` when the captcha stayed up, `extract` when no video link came out. */
  calibration: "challenge" | "extract" | null;
}

export interface Frame {
  seq: number;
  /** Page URL at capture time. */
  url: string;
  /** base64 JPEG, no data: prefix. */
  data: string;
  /** Step that owned the browser when this frame arrived (today always `capture`). */
  stepId: string;
}

export interface SelfTestInput {
  /** IMDb id (`tt0241527`) or a TMDb id. */
  id: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  /** Optional: open this host page instead of asking the source for a link (when the source link call is blocked). */
  pageUrl?: string;
}

export interface RunView {
  id: string;
  input: SelfTestInput;
  running: boolean;
  startedAt: number;
  finishedAt: number | null;
  steps: StepView[];
  /** Every server, in source order, with the result of its own try. */
  servers: ServerTry[];
  /** `passed`, `failed`, `stopped`, `timed out`, or null while running. */
  outcome: string | null;
  error: string | null;
  frames: number;
  /** One frame per step that had a browser: kept after the step and after the run, so each step can be looked back at. */
  stepFrames: Frame[];
  /** Steps whose screenshot failed, with the one-line reason. A step with neither a frame nor a reason says `no frame yet`. */
  stepFrameErrors: Array<{ stepId: string; error: string }>;
  /** One line: rows, resolved, failed, not reached, and each distinct reason with its count. */
  summary: string | null;
}

export interface SelfTestDeps {
  role?: "ADMIN" | "USER";
  store?: CacheStore;
  lookup?: (
    q: { type: "movie" | "tv"; imdbId?: string; tmdbId?: number; season?: number; episode?: number },
    o: { store: CacheStore; frames?: FrameSink },
  ) => Promise<SourceServer[]>;
  link?: (key: string, gosUrl?: string | null, serverName?: string | null) => Promise<{ link: string; challenge?: ChallengeInfo; solver?: string }>;
  capture?: (
    pageUrl: string,
    adapter: HostAdapter,
    opts: {
      onFrame: (f: { data: string; url: string }) => void;
      onFrameError: (reason: string) => void;
      signal: AbortSignal;
    },
  ) => Promise<CaptureResult>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** How many rows may run at once (default WEB_DL_TEST_CONCURRENCY, 3; hard max 4). */
  concurrency?: number;
}

const STEP_TITLES: Array<[string, string]> = [
  ["source", "Source lookup"],
  ["adapter", "Pick the host"],
  ["capture", "Open the host page (Camoufox)"],
  ["probe", "Probe the media URL"],
  ["headers", "Headers for replay"],
  ["clearance", "Clearance cookie"],
];

const MAX_FRAMES = 40;

interface RunState {
  id: string;
  input: SelfTestInput;
  running: boolean;
  startedAt: number;
  finishedAt: number | null;
  steps: StepView[];
  servers: ServerTry[];
  frames: Frame[];
  /** Last frame of every step that had a browser (kept for the whole run and after it). */
  stepFrames: Map<string, Frame>;
  /** Why the last screenshot of a step failed, per step (cleared when a new shot works). */
  stepFrameErrors: Map<string, string>;
  /** The step whose browser is sending frames now. */
  activeStepId: string | null;
  seq: number;
  /** Frames sent since the run started (the kept list is trimmed at the end). */
  frameCount: number;
  outcome: string | null;
  error: string | null;
  summary: string | null;
  /** Rows the source returned (the table is complete even when the run stops early). */
  totalRows: number;
  /** How the browser got past the challenge, with its duration (null = no browser got that far). */
  challenge: ChallengeInfo | null;
  /** The clearance line written at the start: it stays, the challenge sentence is added to it. */
  clearanceLine: string;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
  /** Settles when the whole run (steps and rows) is over, even after a Stop. */
  done: Promise<void> | null;
}

let current: RunState | null = null;

const freshSteps = (): StepView[] => STEP_TITLES.map(([id, title]) => ({ id, title, state: "pending", detail: "", cache: null }));

const step = (state: RunState, id: string): StepView => state.steps.find((s) => s.id === id)!;

const setStep = (state: RunState, id: string, patch: Partial<StepView>): void => {
  Object.assign(step(state, id), patch);
  if (patch.state === "running") {
    state.activeStepId = id;
    // A step that starts again gets a fresh answer about its frames.
    state.stepFrameErrors.delete(id);
  }
};

/** Tests and the API can ask for the run view with `servers` included. */
export function selfTestView(afterSeq = 0): { run: RunView | null; frames: Frame[] } {
  if (!current) return { run: null, frames: [] };
  const s = current;
  const { abort, timer, frames, done, activeStepId, stepFrames, stepFrameErrors, ...rest } = s;
  void abort;
  void timer;
  void done;
  void activeStepId;
  return {
    run: {
      ...rest,
      frames: s.frameCount,
      stepFrames: [...stepFrames.values()],
      stepFrameErrors: [...stepFrameErrors].map(([stepId, error]) => ({ stepId, error })),
    },
    frames: frames.filter((f) => f.seq > afterSeq),
  };
}

export const isSelfTestRunning = (): boolean => !!current?.running;

/** Stop the run now: the browser gets SIGKILL (its whole process group), the running step fails with `reason`. */
export function stopSelfTest(reason = "stopped by the admin"): { ok: true } {
  const state = current;
  if (!state || !state.running) return { ok: true };
  state.abort.abort();
  const running = state.steps.find((s) => s.state === "running");
  if (running) {
    running.state = "fail";
    running.detail = reason;
  }
  finish(state, /timed out/i.test(reason) ? "timed out" : "stopped", reason);
  return { ok: true };
}

function finish(state: RunState, outcome: string, error: string | null): void {
  state.running = false;
  state.finishedAt = Date.now();
  state.outcome = outcome;
  state.error = error;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  // No step may stay "running" once the run is over: the last active step is the one that did not finish.
  for (const s of state.steps) {
    if (s.state !== "running") continue;
    s.state = error ? "fail" : "fail";
    s.detail = s.detail || error || "the run ended before this step finished";
  }
  // A row that never got a browser is pending, never failed: its sentence says the run ended before it started.
  state.servers = state.servers.map((row) =>
    (row.outcome === "pending" || row.outcome === "running") && !keepsChallengeStop(row.reason)
      ? { ...row, outcome: "pending", reason: notReachedReason() }
      : row,
  );
  state.summary = summarizeRows(state.servers, state.totalRows);
  settleClearance(state);
  // In memory only: the last frame stays for the page, the rest is dropped.
  state.frames = state.frames.slice(-1);
  console.log(`[webdl] test mode ${state.id}: ${outcome}${error ? ` (${error})` : ""}`);
}

/** Start one run. Rejects with 409 when a run is already going and 403 for a non-admin. */
export function startSelfTest(input: SelfTestInput, deps: SelfTestDeps = {}): RunView {
  if ((deps.role ?? "ADMIN") !== "ADMIN") throw new HttpError(403, "Admin only");
  if (current?.running) throw new HttpError(409, "a test is already running");
  const id = randomUUID();
  const state: RunState = {
    id,
    input,
    running: true,
    startedAt: Date.now(),
    finishedAt: null,
    steps: freshSteps(),
    servers: [],
    frames: [],
    stepFrames: new Map(),
    stepFrameErrors: new Map(),
    activeStepId: null,
    seq: 0,
    frameCount: 0,
    outcome: null,
    error: null,
    summary: null,
    totalRows: 0,
    challenge: null,
    clearanceLine: "",
    abort: new AbortController(),
    timer: null,
    done: null,
  };
  current = state;
  // The full table (every server of the source) needs longer than the default 3 minutes.
  const timeoutMs = deps.timeoutMs ?? (Number(process.env.WEB_DL_TEST_TIMEOUT_MS) || 180_000);
  state.timer = setTimeout(() => {
    if (current === state && state.running) stopSelfTest(`timed out after ${Math.round(timeoutMs / 1000)} s: the browser was closed`);
  }, timeoutMs);
  console.log(`[webdl] test mode ${id}: ${input.type} ${input.id}${input.season ? ` S${input.season}E${input.episode}` : ""}`);
  state.done = execute(state, deps).catch((e) => {
    if (state.running) {
      const message = e instanceof Error ? e.message : String(e);
      fail(state, message);
    }
  });
  const { run } = selfTestView(0);
  return run!;
}

/** Wait for the current run to finish (tests). */
export async function selfTestSettled(timeoutMs = 5000): Promise<void> {
  const state = current;
  if (!state) return;
  if (state.done) {
    // Wait for the whole run, not just the `running` flag: after a Stop the rows still write their own reason.
    await Promise.race([state.done.catch(() => undefined), new Promise((r) => setTimeout(r, timeoutMs))]);
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (state.running && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

function fail(state: RunState, reason: string): void {
  if (!state.running) return;
  const running = state.steps.find((s) => s.state === "running");
  if (running) {
    running.state = "fail";
    running.detail = running.detail ? `${running.detail} — ${reason}` : reason;
  }
  finish(state, "failed", reason);
}

const cacheLabel = (hit: { ageMs: number } | null) => (hit ? (`hit` as const) : ("miss" as const));
const cacheDetail = (hit: { ageMs: number } | null) => (hit ? `cache hit (${fmtAge(hit.ageMs)})` : "cache miss");

/**
 * The reason a host page produced nothing, in one sentence that names the block and what the browser showed.
 * No stack traces: the admin reads a sentence, not a class name.
 */
export function blockedReason(capture: CaptureResult, label: string): string {
  const html = (capture.html ?? "").toLowerCase();
  const title = (capture.title || capture.finalUrl || "the page").slice(0, 120);
  if (html.includes("hcaptcha") || html.includes("h-captcha") || html.includes("hcaptcha.com")) {
    return `${label} showed an hCaptcha frame that never cleared (the browser stayed on "${title}").`;
  }
  if (capture.challenge === "unsolved" || /just a moment|checking your browser|attention required|ddos-guard/.test(html)) {
    const took = capture.challengeInfo?.how === "unsolved" ? `challenge: unsolved after ${capture.challengeInfo.seconds.toFixed(1)} s: ` : "";
    return `${took}${label} blocked the browser with a challenge page that never passed (the browser stayed on "${title}").`;
  }
  if (/voe/i.test(label) && !html.includes("pass_md5")) {
    return `The ${label} page had no pass_md5 token, so the adapter could not build a link (the browser showed "${title}").`;
  }
  return `${label} loaded "${title}" but the player never asked for a video file (the link is dead or the player changed).`;
}

/**
 * One sentence for a request that failed: the URL that was called, the cause and what to do next. A bare "fetch failed"
 * is never shown: when the error carries no detail, it is classified here (DNS, refused, reset, timeout, TLS, HTTP).
 */
export function requestFailure(what: string, url: string, e: unknown): string {
  // A sourceFetch failure already carries the URL, the status, the wait and the next step: print it as it is.
  if (isWebdlError(e)) return e.message;
  return describeRequestFailure({ what, url, error: e });
}

/**
 * The clearance step is never a pass. It says whether a cookie was saved and what the challenge did, with its duration, so
 * a person can tell which of the three outcomes happened without the container log.
 */
function settleClearance(state: RunState): void {
  const clearanceStep = step(state, "clearance");
  if (clearanceStep.state === "pending") return;
  clearanceStep.state = "info";
  const line = challengeSentence(state.challenge);
  clearanceStep.detail = state.clearanceLine ? `${state.clearanceLine} · ${line}` : line;
}

const UNSOLVED_SENTENCE = /challenge: unsolved after [\d.]+ s/i;

/** The `challenge: unsolved after N s` phrase a failure carries, or null. */
export function unsolvedSentence(message: string): string | null {
  return UNSOLVED_SENTENCE.exec(message)?.[0] ?? null;
}

/** A row stopped by an unsolved challenge keeps that reason when the run ends, so the table shows one clear cause. */
const keepsChallengeStop = (reason: string | null | undefined): boolean =>
  !!reason && reason.includes("could not pass the challenge");

/** The source solver's result a failed source call carries (`cfsolve: failed (...)`), or "" when it did not run. */
function solverFromError(e: unknown): string {
  const value = (e as { solver?: unknown } | null | undefined)?.solver;
  return typeof value === "string" ? value.trim() : "";
}

/** Keep the challenge result of the browser that saw one: the page then says what happened and how long it took. */
function noteChallenge(state: RunState, info: ChallengeInfo | null | undefined): void {
  if (!info) return;
  if (state.challenge && state.challenge.how !== "unknown") return;
  state.challenge = info;
}

/** One short sentence for a step, no file paths and no class names: the admin reads the reason, not a trace. */
export function plainReason(message: string): string {
  const first = message
    .replace(/\/workspace\/[^\s,;)]+/g, "…")
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=\.)\s+/)[0];
  return (first.length > 300 ? `${first.slice(0, 297)}…` : first).replace(/\.$/, "");
}

async function execute(state: RunState, deps: SelfTestDeps): Promise<void> {
  // Name the Rust Cloudflare solver in the container log before any source call: the test image must be recognizable.
  console.log(`[webdl] source: solver: ${cfsolveStatusLine()}`);
  const store = deps.store ?? defaultStore();
  // Frames go to the step that is running: the source step owns the source browser, the adapter step the host pages.
  const sink: FrameSink = {};
  const query = {
    type: state.input.type,
    imdbId: /^tt\d+$/i.test(state.input.id) ? state.input.id : undefined,
    tmdbId: /^tt\d+$/i.test(state.input.id) ? undefined : Number(state.input.id),
    season: state.input.type === "tv" ? state.input.season : undefined,
    episode: state.input.type === "tv" ? state.input.episode : undefined,
  };
  // The normal lookup asks the site's own api by id; an injected lookup (a test) keeps the api route label too.
  // The link call also passes the title ids and the server name so the embed page can be tried before `/l`.
  const link =
    deps.link ??
    ((key: string, gosUrl?: string | null, serverName?: string | null) =>
      primesrcProvider.link(key, { frames: sink, gosUrl, query, serverName }));
  const doFetch = deps.fetchImpl ?? fetch;
  const onFrame = (f: { data: string; url: string }) => {
    state.seq += 1;
    state.frameCount += 1;
    const stepId = state.activeStepId ?? "adapter";
    const frame = { seq: state.seq, url: f.url, data: f.data, stepId };
    state.frames.push(frame);
    if (state.frames.length > MAX_FRAMES) state.frames.splice(0, state.frames.length - MAX_FRAMES);
    // Keep the newest frame of this step: the step can be looked back at after it ends.
    state.stepFrames.set(stepId, frame);
    // A working shot clears an older failure for this step.
    state.stepFrameErrors.delete(stepId);
  };
  const onFrameError = (reason: string) => {
    const stepId = state.activeStepId ?? "adapter";
    state.stepFrameErrors.set(stepId, reason.trim() || "unknown reason");
  };
  sink.onFrame = onFrame;
  sink.onFrameError = onFrameError;
  const clearance = await getClearance();
  const clearanceLine = await clearanceStatus();
  state.clearanceLine = clearanceLine;
  const clearanceTag = clearance ? "with clearance" : "no clearance";

  // 1 — the real source call.
  setStep(state, "source", { state: "running" });
  // The cache row this run will really use: the full lookup on the api route, the plain list when a caller injected
  // its own `lookup`. The two have different shapes and different keys.
  const sourceKey = deps.lookup
    ? keys.source(query, primesrcProvider.baseUrl())
    : keys.sourceLookup(query, primesrcProvider.baseUrl());
  const sourceHit = await getEntry<unknown>(sourceKey, store);
  setStep(state, "source", { cache: cacheLabel(sourceHit), detail: cacheDetail(sourceHit) });
  let servers: SourceServer[];
  // Which route really ran, in the owner's words: the api, or the item page (`WEB_DL_SOURCE_ROUTE=page`).
  let sourceRoute = SOURCE_ROUTES.api.label;
  let pageTitle = "";
  try {
    // The source browser's frames belong to this step, so the panel has a picture for the source lookup too.
    if (deps.lookup) {
      servers = await deps.lookup(query, { store, frames: sink });
      sourceRoute = SOURCE_ROUTES.api.label;
    } else {
      const found = await primesrcProvider.lookupResult!(query, { store, frames: sink });
      // A lookup with no route or no server list is read in plain words here, never through a thrown TypeError.
      servers = lookupServers(found);
      sourceRoute = lookupRouteLabel(found);
      pageTitle = typeof found?.pageTitle === "string" ? found.pageTitle : "";
    }
  } catch (e) {
    // Name the request and its real cause: the URL, the answer or the socket error, and the next step.
    return fail(state, requestFailure("Source lookup", primesrcSearchUrl(query), e));
  }
  if (!servers.length) return fail(state, `Source lookup ${primesrcSearchUrl(query)} returned no servers for this id.`);
  setStep(state, "source", {
    state: "pass",
    detail: `${servers.length} server(s): ${servers.map((s) => s.name).join(", ")} · ${sourceRoute}` +
      (pageTitle ? ` (the page says "${pageTitle}")` : "") +
      ` · ${cacheDetail(sourceHit)}`,
    cache: cacheLabel(sourceHit),
  });

  // The saved cookie is not a step that can fail. It is only a pass when a cookie exists and this run replays it;
  // without one the step is neutral information, not a success.
  setStep(state, "clearance", { state: "info", detail: clearanceLine });

  // 2 — try every server in order: link through the browser page, then its host page, until one resolves.
  setStep(state, "adapter", { state: "running" });
  const rows = mapSourceServers(servers);
  const override = state.input.pageUrl?.trim() || "";
  if (override) {
    // The admin can type any page here: the same rule as a pasted link applies (http/https, public host only).
    try {
      assertPublicUrl(override);
    } catch (e) {
      return fail(state, e instanceof Error ? e.message : String(e));
    }
  }
  const overrideAdapter = override ? findAdapter(override) : null;
  if (override && !overrideAdapter) return fail(state, `No host adapter handles ${new URL(override).hostname}.`);

  const queue = override ? rows.slice(0, 1) : rows;
  state.totalRows = queue.length;
  const limit = Math.min(4, Math.max(1, deps.concurrency ?? testConcurrency()));
  const adapterOf = (row: (typeof queue)[number]) => (override ? overrideAdapter! : row.adapter ? adapterForSourceName(row.name) : null);

  // The table is complete from the start: rows that never get a browser stay pending, not failed.
  state.servers = queue.map((row) => ({
    name: row.name,
    adapter: adapterOf(row)?.id ?? null,
    outcome: "pending" as const,
    reason: waitingReason(),
    mediaHost: null,
    pageUrl: null,
    calibration: null,
  }));

  // The first `challenge: unsolved after N s` on a host stops every later row of that host in this run, with one reason.
  const blocked = new Map<string, { where: string; sentence: string }>();
  const stopFor = (key: string) => blocked.get(key);
  const noteUnsolved = (key: string, where: string, message: string, solver = "") => {
    const sentence = unsolvedSentence(message);
    if (sentence && !blocked.has(key)) blocked.set(key, { where, sentence: solver ? `${sentence} · ${solver}` : sentence });
    return sentence;
  };

  type Winner = { index: number; adapter: HostAdapter; stream: ResolvedStream; pageUrl: string; linkHit: { ageMs: number } | null };
  const winners: Winner[] = [];
  // The first row's source link call runs alone, and the rows that started beside it wait for it. A source challenge
  // that stays up then stops every waiting row with that one reason instead of launching more browsers on the same
  // stuck page; after a real answer the rows ask for their own key, with the cookies of the first call already kept.
  type SourceProbe = Promise<
    { ok: true; value: Awaited<ReturnType<typeof link>> } | { ok: false; error: unknown }
  >;
  let sourceProbe: SourceProbe | null = null;

  // One browser per row. The pool only caps how many rows are in flight; no two rows share a Camoufox process.
  const settled = await runWithConcurrency(queue, limit, async (row, index) => {
    const adapter = adapterOf(row);
    if (!adapter) {
      state.servers[index] = {
        name: row.name,
        adapter: null,
        outcome: "failed",
        reason: "no host adapter for this server",
        mediaHost: null,
        pageUrl: null,
        calibration: null,
      };
      return null;
    }
    if (state.abort.signal.aborted) return null;
    // The source itself is blocked, or this host's challenge already stayed unsolved: do not repeat a doomed attempt.
    const already = stopFor("source") ?? stopFor(adapter.id);
    if (already) {
      state.servers[index] = {
        ...state.servers[index],
        outcome: "pending",
        reason: stoppedByChallengeReason(already.where, already.sentence),
      };
      return null;
    }
    state.servers[index] = { ...state.servers[index], outcome: "running", reason: "opening the page in a browser" };
    // Which call the row is in, so a failure is filed under the right host.
    let stage = "source";
    try {
      stage = "source";
      let sourceLink: Awaited<ReturnType<typeof link>> | null = null;
      if (!override) {
        let probe = sourceProbe;
        let owner = false;
        if (!probe) {
          owner = true;
          probe = Promise.resolve()
            .then(() => link(row.key, row.gosUrl, row.name))
            .then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            );
          sourceProbe = probe;
        }
        const outcome = await probe;
        if (outcome.ok) {
          sourceLink = owner ? outcome.value : await link(row.key, row.gosUrl, row.name);
        } else {
          const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          const sentence = unsolvedSentence(message);
          if (sentence && !owner) {
            const solver = solverFromError(outcome.error);
            state.servers[index] = {
              ...state.servers[index],
              outcome: "pending",
              reason: stoppedByChallengeReason("the source", solver ? `${sentence} · ${solver}` : sentence),
            };
            return null;
          }
          if (owner) throw outcome.error;
          // Not a source challenge: this row asks for its own key.
          sourceLink = await link(row.key, row.gosUrl, row.name);
        }
      }
      noteChallenge(state, sourceLink?.challenge);
      // The row names the source solver that cleared `/l` (or failed before the browser fallback), in its own words.
      const sourceSummary = sourceLink?.challenge?.summary?.trim() ?? "";
      const sourceSolver =
        sourceLink?.solver?.trim() ||
        (sourceSummary.startsWith("cfsolve:")
          ? sourceSummary
          : sourceLink?.challenge?.how === "cfsolve" && sourceSummary
            ? `cfsolve: ${sourceSummary}`
            : "");
      const sourceSolverNote = sourceSolver ? ` · ${sourceSolver}` : "";
      const pageUrl = override || sourceLink!.link;
      // The page is known before the browser opens: a failed row can then offer a calibration on this page.
      state.servers[index] = { ...state.servers[index], pageUrl };
      const linkHit = override ? null : await getEntry<CachedLink>(keys.link(pageUrl), store);
      if (linkHit) {
        const stream = linkHit.value.stream as ResolvedStream;
        state.servers[index] = {
          name: row.name,
          adapter: adapter.id,
          outcome: "resolved",
          reason: `link cache hit (${fmtAge(linkHit.ageMs)}): no browser started`,
          mediaHost: new URL(stream.url).hostname,
          pageUrl,
          calibration: null,
        };
        winners.push({ index, adapter, stream, pageUrl, linkHit });
        return null;
      }
      // No browser for the link itself is already behind us: this is the host page.
      const runCapture = (calibration?: { x: number; y: number; purpose: "challenge" | "extract" }) =>
        deps.capture
          ? deps.capture(pageUrl, adapter, { onFrame, onFrameError, signal: state.abort.signal })
          : capturePage({
              pageUrl,
              host: adapter.id,
              clickText: adapter.clickText,
              settleMs: adapter.settleMs,
              frames: true,
              onFrame,
              onFrameError,
              signal: state.abort.signal,
              timeoutMs: 120_000,
              cookies: clearance?.cookie,
              userAgent: clearance?.userAgent,
              calibration,
            });
      const pickOf = (c: CaptureResult) =>
        adapter.pick({
          pageUrl,
          finalUrl: c.finalUrl || pageUrl,
          html: c.html,
          title: c.title,
          requests: c.requests,
          userAgent: c.userAgent,
          cookies: c.cookies,
          challenge: c.challenge,
        });
      stage = adapter.id;
      let capture = await runCapture();
      noteChallenge(state, capture.challengeInfo);
      let picked = pickOf(capture);
      // The automatic attempt failed: a click the owner saved for this host and page runs next. Never when the automatic
      // attempt worked, and never for another host.
      let calibrationNote = "";
      const purpose = calibrationPurposeFor({ found: !!picked, challenge: capture.challenge });
      if (!deps.capture && purpose) {
        const saved = await findCalibration({ host: adapter.id, url: pageUrl, purpose });
        if (saved) {
          capture = await runCapture({ x: saved.x, y: saved.y, purpose });
          noteChallenge(state, capture.challengeInfo);
          if (capture.calibrationUsed) {
            // A real use: the sidecar applied the saved click in a live browser.
            await markCalibrationUsed(saved.id);
            picked = pickOf(capture);
            calibrationNote = ` · used saved calibration for ${saved.domain}`;
          }
        }
      }
      if (!picked) {
        throw Object.assign(new Error(blockedReason(capture, adapter.label)), {
          calibration: capture.challenge === "unsolved" ? "challenge" : "extract",
        });
      }
      state.servers[index] = {
        name: row.name,
        adapter: adapter.id,
        outcome: "resolved",
        reason: `${clearanceTag} · ${picked.kind} · challenge ${capture.challenge}${capture.challengeClicked ? " · checkbox clicked" : ""}${calibrationNote}${sourceSolverNote}`,
        mediaHost: new URL(picked.url).hostname,
        pageUrl,
        calibration: null,
      };
      winners.push({ index, adapter, stream: picked, pageUrl, linkHit: null });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // The row also names the request that failed, so "fetch failed" alone can never be the whole story.
      const request = override ? `the host page ${override}` : primesrcLinkUrl(row.key);
      // A failure the owner can fix with a click offers `calibrate` on the page: the challenge stayed up, or no link came.
      const suggest = (e as { calibration?: "challenge" | "extract" }).calibration ?? null;
      const solver = solverFromError(e);
      // A source challenge that failed after cfsolve: the clearance step shows the solver's own result too.
      if (solver && stage === "source") {
        const secs = Number(/challenge: unsolved after ([\d.]+) s/i.exec(message)?.[1] ?? 0);
        noteChallenge(state, { state: "unsolved", how: "unsolved", seconds: secs, summary: solver });
      }
      // One unsolved challenge on this host stops the rest of its rows in this run.
      noteUnsolved(stage, stage === "source" ? "the source" : adapter.label, message, solver);
      const reasonText = plainReason(message);
      const solverBit = solver && !reasonText.includes(solver) ? `${solver} · ` : "";
      state.servers[index] = {
        name: row.name,
        adapter: adapter.id,
        outcome: "failed",
        reason: `${clearanceTag} · ${solverBit}${reasonText} (request: ${request})`,
        mediaHost: null,
        pageUrl: state.servers[index]?.pageUrl ?? null,
        calibration: suggest,
      };
    }
    return null;
  });
  // A worker that threw before it could write its row still owns that row; the rest of the table is unaffected.
  settled.forEach((slot, index) => {
    if (slot.ok) return;
    const adapter = adapterOf(queue[index]);
    state.servers[index] = {
      name: queue[index].name,
      adapter: adapter?.id ?? null,
      outcome: "failed",
      reason: `${clearanceTag} · ${plainReason(slot.error)}`,
      mediaHost: null,
      pageUrl: state.servers[index]?.pageUrl ?? null,
      calibration: null,
    };
  });
  // Stop already finished the run (and killed every browser process group): only refresh the summary, never the steps.
  if (!state.running) {
    // Rows that never got a browser stay pending and say the run ended before they started.
    state.servers = state.servers.map((row) =>
      row.outcome === "pending" && !keepsChallengeStop(row.reason) ? { ...row, reason: notReachedReason() } : row,
    );
    state.summary = summarizeRows(state.servers, state.totalRows);
  settleClearance(state);
    return;
  }
  winners.sort((a, b) => a.index - b.index);
  const winner = winners[0] ?? null;
  const tried = state.servers.filter((s) => s.adapter).length;
  const resolved = state.servers.filter((s) => s.outcome === "resolved").length;
  if (!winner) {
    const first = state.servers.find((s) => s.adapter && s.outcome === "failed") ?? state.servers.find((s) => s.outcome === "failed");
    return fail(state, `None of the ${state.servers.length} servers resolved${first ? ` (${first.name}: ${first.reason})` : ""}.`);
  }
  setStep(state, "adapter", {
    state: "pass",
    detail: `${tried} server(s) tried, ${resolved} resolved · the table has every server`,
  });

  // 3 — the host page that resolved. The frames of that page arrived during step 2 (its browsers did the opening),
  // so keep the winner's frame under this step too: the panel can then show what step 3 saw.
  const winFrame =
    [...state.stepFrames.values()].filter((f) => f.url === winner.pageUrl).at(-1) ?? state.stepFrames.get("adapter");
  if (winFrame) state.stepFrames.set("capture", { ...winFrame, stepId: "capture" });
  setStep(state, "capture", {
    state: "pass",
    cache: winner.linkHit ? "hit" : "miss",
    detail: winner.linkHit
      ? `cache hit (${fmtAge(winner.linkHit.ageMs)}): no browser started · ${winner.stream.url.slice(0, 60)}…`
      : `${winner.pageUrl.slice(0, 70)} → ${winner.stream.url.slice(0, 60)}… · ${winner.stream.kind}`,
  });

  // 4 — prove it is a stream: one ranged request, the status, the total, the type and real bytes.
  setStep(state, "probe", { state: "running" });
  const stream = winner.stream;
  const probe = await doFetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    redirect: "follow",
    signal: AbortSignal.any([state.abort.signal, AbortSignal.timeout(20_000)]),
  }).catch((e: unknown) => {
    throw new Error(requestFailure("Media request", stream.url, e));
  });
  // Read a bounded sample: a host that ignores Range must not push a whole film through memory.
  const MAX_PROBE_BYTES = 64 * 1024;
  const reader = probe.body?.getReader();
  const parts: Buffer[] = [];
  let read = 0;
  while (reader && read < MAX_PROBE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = value.byteLength > MAX_PROBE_BYTES - read ? value.subarray(0, MAX_PROBE_BYTES - read) : value;
    parts.push(Buffer.from(take));
    read += take.byteLength;
  }
  await reader?.cancel().catch(() => {});
  const body = Buffer.concat(parts);
  const first = body.subarray(0, 16);
  const hex = [...first].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const contentRange = probe.headers.get("content-range") ?? "";
  const rangeTotal = /\/\s*(\d+)\s*$/.exec(contentRange);
  if (probe.status !== 200 && probe.status !== 206) {
    return fail(state, `The media URL ${stream.url} answered HTTP ${probe.status}, so this is not a playable stream.`);
  }
  if (first.length < 16) {
    return fail(state, `The media URL answered HTTP ${probe.status} but sent ${first.length} byte(s), so the stream is empty.`);
  }
  const total = rangeTotal ? Number(rangeTotal[1]) : 0;
  setStep(state, "probe", {
    state: "pass",
    detail: `HTTP ${probe.status} · ${body.length} byte(s) read · Content-Range ${contentRange || "(none)"} · ${
      probe.headers.get("content-type") ?? "content type not sent"
    } · first 16 bytes ${hex}`,
  });

  // 5 — the headers, ready to replay, cookie never printed.
  setStep(state, "headers", { state: "running" });
  const headers = redactedForLog(stream.headers);
  const names = Object.keys(headers);
  setStep(state, "headers", {
    state: "pass",
    detail: names.length
      ? `${names.map((k) => (k.toLowerCase() === "cookie" ? "Cookie: [redacted]" : `${k}: ${headers[k].slice(0, 80)}`)).join(" · ")}`
      : "The host asked for no extra headers.",
  });

  // A real link, probed: keep it for the downloader's five minutes, like any other resolve.
  if (!stream.live) await putEntry(keys.link(winner.pageUrl), { stream, total } satisfies CachedLink, ttlFor("link"), store);
  finish(state, "passed", null);
}
