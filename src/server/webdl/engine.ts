/**
 * Browser sidecar driver.
 *
 * Node spawns `scripts/browser/capture.py` with a JSON job on stdin. The script opens the page in Chromium through
 * Patchright (a stealth-patched Playwright) with stock Playwright Chromium as the fallback, waits for the challenge,
 * clears Cloudflare Turnstile or interstitial pages with playwright-captcha's ClickSolver when it can, and streams one
 * NDJSON line per event on stdout. We keep every media request with the headers needed to replay it. Nothing else in the
 * app depends on Python: without the sidecar the rest of Rift builds and runs, and this module throws a clear "engine
 * unavailable" error.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CapturedRequest, ChallengeInfo } from "./types";
import { WebdlError } from "./types";
import { boxProblem, readBoxSize } from "./resources";
import { challengeOuterMs, webdlConfig, webdlSidecarEnv } from "./config";

/**
 * The aim record the sidecar sent with a challenge event, or undefined.
 *
 * A record without a numeric aim point is dropped: a row must never print an aim it cannot trust, and the sidecar only
 * sends this object once it has measured and photographed an attempt.
 */
function aimOf(value: unknown): ChallengeInfo["aim"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const pair = (v: unknown): [number, number] | undefined => {
    if (!Array.isArray(v) || v.length !== 2) return undefined;
    const a = Number(v[0]);
    const b = Number(v[1]);
    return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : undefined;
  };
  const n = Number(raw.n);
  const dpr = Number(raw.dpr);
  const pointer = pair(raw.pointer);
  const viewport = pair(raw.viewport);
  return {
    x,
    y,
    ...(Number.isFinite(n) ? { n } : {}),
    ...(pointer ? { pointer } : {}),
    ...(raw.under ? { under: String(raw.under) } : {}),
    ...(typeof raw.onWidget === "boolean" ? { onWidget: raw.onWidget } : {}),
    ...(viewport ? { viewport } : {}),
    ...(Number.isFinite(dpr) ? { dpr } : {}),
    ...(raw.file ? { file: String(raw.file) } : {}),
  };
}

/** One source row the rendered item page carried, with the `/links/gos/<key>` link the page itself filled in. */
export interface CatalogueRow {
  version: string | null;
  host: string;
  hostId: number | null;
  quality: string | null;
  views: string | null;
  /** `/links/gos/<key>` on the site, absolute. Empty when the page never filled it. */
  href: string;
  key: string;
}

/** What the sidecar read off the rendered item page, and where it went to find it. */
export interface CatalogueRead {
  stage: "search" | "item" | "error";
  query: string;
  year?: number | null;
  url: string;
  pageTitle: string;
  results: { url: string; title: string }[];
  chosen: string;
  chosenTitle: string;
  rows: CatalogueRow[];
  headline?: string;
  total?: number;
  filled?: number;
  error?: string;
  seconds: number;
}

/** Where a `/links/gos/<key>` page ended up, after its own challenge and its own redirect. */
export interface FollowResult {
  url: string;
  finalUrl: string;
  redirected: boolean;
  challenge: string;
  seconds: number;
}

export interface CaptureOptions {
  pageUrl: string;
  /**
   * Read the source table off the rendered item page the site shows, instead of an endpoint: search in the page's own
   * box, open the match, hover every row. `pageUrl` is unused for this mode (pass "").
   */
  catalogue?: { query: string; year?: number; type: "movie" | "tv"; season?: number; episode?: number; root?: string };
  /** Follow a `/links/gos/<key>` page through its own Turnstile to the host page it redirects to. */
  follow?: boolean;
  host: string;
  /** Budget for one browser attempt (load + challenge + first media request). */
  timeoutMs?: number;
  /** How many fresh browser attempts to make when the challenge does not take. */
  attempts?: number;
  /** Budget for the whole capture, all attempts together (the source challenge budget). */
  deadlineMs?: number;
  headless?: boolean;
  /** Proxy URL for a residential IP, when the host blocks datacenter ranges. */
  proxy?: string;
  /** Extra button labels to click before the player starts. */
  clickText?: string[];
  /** How long to keep listening after load for a media request. */
  settleMs?: number;
  /**
   * API mode: after the challenge is passed, run these GETs inside the cleared page (same cookies and clearance) and
   * return their bodies. Used by the source provider; the page itself is only loaded to pass the challenge.
   */
  json?: string[];
  /** Cookie header to restore before the first navigation (a clearance from an earlier API session on that origin). */
  cookies?: string;
  /** User agent the clearance was solved with. Cloudflare checks the pair together. */
  userAgent?: string;
  /** API mode only: which strategies to run in this session (`same-context`, `navigate`). Default: both. */
  strategies?: string[];
  /** Stream a JPEG screenshot about twice a second (admin test mode). Never written to disk. */
  frames?: boolean;
  /** Called for every frame; `data` is base64 JPEG. */
  onFrame?: (frame: { data: string; url: string }) => void;
  /** Why a screenshot could not be taken: the step shows `frame capture failed: <reason>`. */
  onFrameError?: (reason: string) => void;
  /** Stop the browser now (admin Stop button, run timeout). */
  signal?: AbortSignal;
  /**
   * A click the owner saved for this host and page, as a fraction of the frame. The sidecar applies it only after its own
   * attempt failed: after the challenge stayed up (purpose `challenge`), or when the player asked for no video file
   * (purpose `extract`). It is never applied when the automatic path already worked.
   */
  calibration?: { x: number; y: number; purpose: "challenge" | "extract" };
  /**
   * A source call: the saved click runs only after the automatic attempt failed, never before it. A host page leaves this
   * off, so its saved click goes down first. The sidecar re-checks the page before it clicks: a page that is already clear
   * is never clicked.
   */
  calibrationAfter?: boolean;
  /**
   * Live calibration: pause at the point the owner must click (`challenge` on the challenge page, `extract` when no video
   * link came out). The page sends the click point with `click()`; the same browser continues from it.
   */
  calibrate?: "challenge" | "extract";
  /**
   * A calibration session changed phase (waiting for a click, clicked, rejected, timed out). A `clicked` event with a
   * point and `source: "vnc"` is a real click the owner made on the shared screen, not one from the frame.
   */
  onCalibrate?: (event: {
    phase: string;
    url: string;
    purpose?: string;
    reason?: string;
    point?: { x: number; y: number; width: number; height: number };
    source?: "vnc";
  }) => void;
  /**
   * Pause a real job on the page and wait for the owner's click (0 = off). The page stays open, so after a click that
   * works the same page gives the media request and the HTML: the job carries on where it stopped.
   */
  handoffMs?: number;
  /** The handoff changed phase: waiting (with the frame), clicked, cleared, rejected or timeout. */
  onHandoff?: (event: HandoffEvent) => void;
  /**
   * How long the click path may spend on a page that shows a tick box (`WEB_DL_SOURCE_CHALLENGE_MS`). 0 = the whole
   * budget. A self-resolving interstitial is never cut by this: it may use the capture deadline.
   */
  challengeClickMs?: number;
  /**
   * The hard outer limit for the whole challenge loop, in ms (`WEB_DL_CHALLENGE_OUTER_MS`). The sidecar clicks on its
   * interval, clicks again after a budget ends with the box unchecked, and reloads the page — all inside this limit.
   */
  challengeOuterMs?: number;
  /**
   * The page was classified (`waiting for cloudflare to clear itself (no checkbox on the page)`), so a row can say which
   * Cloudflare page it met while it is still waiting, not only when the call ends.
   */
  onChallenge?: (info: { kind: ChallengeInfo["kind"]; note: string }) => void;
  /**
   * The generic engine's capture: keep the whole play session (every request, with its content type and size) instead of
   * the first media request, and let the page play for `playMs` more seconds before stopping.
   */
  generic?: boolean;
  playMs?: number;
  /**
   * Embed mode: open the source's own embed page (the tiny selector the player shows), click its play splash, wait
   * `settleMs` and report every frame, iframe src and request it saw. Used before the protected link endpoint.
   */
  embed?: boolean;
}

/** One step of a handoff: the owner must click, his click went in, it cleared the page, it did not, or time ran out. */
export interface HandoffEvent {
  phase: "waiting" | "clicked" | "cleared" | "rejected" | "timeout";
  url: string;
  purpose?: "challenge" | "extract";
  secondsLeft: number;
  seconds?: number;
  reason?: string;
  frame?: { data: string; url: string };
}

export interface CapturedJson {
  url: string;
  status: number;
  body: string;
  contentType?: string;
  /** Which API strategy produced it (same-context, navigate). */
  strategy?: string;
}

export type CaptureStageName = "nav" | "challenge" | "extraction";
export interface CaptureStage {
  stage: CaptureStageName;
  url: string;
  reason: string;
}

/**
 * How the sidecar ended. The owner saw "the browser exited without a result" for every row and it hid the cause: the exit
 * code, the signal, the display, whether a browser ever started, and the last stderr lines now travel together, so one row
 * says what really happened.
 */
export interface SidecarEnding {
  /** The sidecar's exit code, or null when a signal killed it. */
  code: number | null;
  /** `SIGKILL`, `SIGABRT`, …, or null when the sidecar exited on its own. */
  signal: string | null;
  /** The last 20 lines of the sidecar's stderr, oldest first. */
  stderr: string[];
  /** The display the sidecar reported, else the one this process has. */
  display: string | null;
  headless: boolean;
  /** Did the sidecar get as far as starting the browser process? */
  browserStarted: boolean;
  /** The stage the capture reached, or null when it died before any stage. */
  stage: CaptureStageName | null;
}

/** How many stderr lines a row keeps. Enough to name a real cause, short enough for a row note. */
export const STDERR_TAIL_LINES = 20;

/** Signal number → name. Node reports a signal death as -9 (SIGKILL) or as 137 (128 + 9); both land here. */
const SIGNAL_BY_NUMBER: Record<number, string> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  4: "SIGILL",
  6: "SIGABRT",
  9: "SIGKILL",
  11: "SIGSEGV",
  15: "SIGTERM",
};

/** What each fatal signal usually means here, in the owner's words. */
const SIGNAL_REASON: Record<string, string> = {
  SIGKILL: "likely out of memory: the container killed it",
  SIGABRT: "the browser crashed (abort)",
  SIGSEGV: "the browser crashed (segfault)",
  SIGILL: "the browser crashed (illegal instruction)",
  SIGTERM: "something stopped the process",
};

/** The signal name for an exit that a signal ended, in either shape Node reports it (code 137, or -9). */
export function exitSignal(code: number | null, signal: string | null): string | null {
  if (signal) return signal;
  if (code === null) return null;
  // -9 → signal 9, 137 → signal 9: the same death, two shapes.
  if (code < 0) return SIGNAL_BY_NUMBER[-code] ?? `signal ${-code}`;
  if (code > 128) return SIGNAL_BY_NUMBER[code - 128] ?? `signal ${code - 128}`;
  return null;
}

/** The last `lines` non-empty stderr lines, oldest first. */
export function stderrTail(text: string, lines = STDERR_TAIL_LINES): string[] {
  const all = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return all.slice(-lines);
}

/**
 * The one sentence a failed capture gives. It never says "without a result": it names the exit code, the signal when one
 * ended the process (137 = out of memory, 134 = a crash), the stage that was reached, the display and whether a browser
 * started, and it ends with the last 20 stderr lines.
 *
 *   sidecar exited 137 (SIGKILL — likely out of memory: the container killed it) before stage extraction at https://…
 *   — display: :99 (headed); the browser did not start — stderr: line one | line two
 */
export function sidecarFailureText(input: { ending: SidecarEnding; url: string; stageReason?: string | null }): string {
  const { ending } = input;
  const signal = exitSignal(ending.code, ending.signal);
  const signalNote = signal ? ` (${signal}${SIGNAL_REASON[signal] ? ` — ${SIGNAL_REASON[signal]}` : ""})` : "";
  const code = ending.code === null ? "no code" : String(ending.code);
  const stage = ending.stage ?? "nav";
  const where = `before stage ${stage} at ${input.url}`;
  const reason = input.stageReason?.trim() ? `: ${input.stageReason.trim()}` : "";
  const display = ending.display ? `${ending.display} (${ending.headless ? "headless" : "headed"})` : `not set (${ending.headless ? "headless" : "headed"})`;
  const browser = ending.browserStarted ? "the browser started" : "the browser did not start";
  const stderr = ending.stderr.length ? ending.stderr.join(" | ") : "(no stderr)";
  return `sidecar exited ${code}${signalNote} ${where}${reason} — display: ${display}; ${browser} — stderr: ${stderr}`;
}

/**
 * Backwards-compatible alias for the old name: the same sentence, built from an ending. Kept so one failure path exists.
 */
export function captureFailureText(ending: SidecarEnding, url: string, stageReason?: string | null): string {
  return sidecarFailureText({ ending, url, stageReason });
}

/**
 * The signal that ended this capture, when one did (`SIGKILL` = the kernel or the container killed it, usually memory).
 * A capture killed this way is never retried: a second browser needs the same memory the first one lost.
 */
export function killedBySignal(e: unknown): string | null {
  const ending = (e as { ending?: SidecarEnding } | null | undefined)?.ending;
  if (!ending) return null;
  return exitSignal(ending.code, ending.signal);
}

/** The sidecar's own report of the display it will use, and of the moment the browser process is up. */
interface SidecarStart {
  display: string | null;
  headless: boolean;
}

export interface CaptureResult {
  finalUrl: string;
  title: string;
  html: string;
  requests: CapturedRequest[];
  userAgent: string;
  cookies: string;
  challenge: "none" | "solved" | "unsolved" | "unknown";
  /** Was a Turnstile / hCaptcha checkbox clicked, and did the page move on? */
  challengeClicked?: boolean;
  /** How the challenge ended and how long it took (shown on the admin test page and in the download job). */
  challengeInfo?: ChallengeInfo;
  /** `document.body.innerText` (a JSON endpoint navigated to directly puts its answer here). */
  bodyText?: string;
  log: string[];
  /** API mode only: the bodies of the requested URLs. */
  json: CapturedJson[];
  /** Legacy NopeCHA state. The Chromium browser loads no addons, so this is normally absent or not loaded. */
  nopecha?: { loaded: boolean; keySet: string; detail?: string; skipped?: boolean };
  /** Why the last screenshot failed (null = the shots worked or none were asked for). */
  frameError?: string | null;
  /**
   * The page (or the browser) went away during this capture, and what the run did about it: a fresh page or a relaunched
   * browser, and how many of each this row used. Null when the page never went away.
   */
  recovery?: string | null;
  /** A saved click really ran in this capture, and what it was for. */
  calibrationUsed?: "challenge" | "extract";
  /** The saved click ran and the challenge page then cleared (false = it was still up). Undefined = not reported. */
  calibrationCleared?: boolean;
  /** Where the capture died (nav, challenge, extraction), with the URL and a plain reason. Never a bare exit code. */
  stage?: CaptureStage | null;
  /** How the sidecar ended: exit code, signal, display, browser start, stderr tail. */
  ending?: SidecarEnding;
  /** Catalogue mode: the rows the rendered item page carried, and the page's own title. */
  catalogue?: CatalogueRead;
  /** Follow mode: the page a `/links/gos/<key>` link reached. */
  followed?: FollowResult;
  /** Embed mode: the source's embed page and what its frames, iframes and requests carried. */
  embed?: EmbedResult;
}

/** One request the embed page made, kept for its host link and for the log. */
export interface EmbedRequestInfo {
  url: string;
  method?: string;
  resourceType?: string;
  status?: number;
  contentType?: string;
}

/** What the embed page showed: every frame URL, every iframe src and every request it made. */
export interface EmbedResult {
  url: string;
  frames: string[];
  iframes: string[];
  requests: EmbedRequestInfo[];
}

const DEFAULT_TIMEOUT = 90_000;

/** Extra headers/lines a host needs are not our business: only the proxy can be set per host. */
const hostKey = (host: string) => host.replace(/[^a-z0-9]/gi, "_").toUpperCase();

/**
 * Proxy for one host. `WEB_DL_PROXY_<HOST>` wins over `WEB_DL_PROXY`, so a residential IP can be used only where the host
 * blocks datacenter ranges (for example `WEB_DL_PROXY_VOE=http://user:pass@host:port`).
 */
export function proxyForHost(host: string): string | undefined {
  // A per-host env var still wins (it is the narrowest setting), then the admin setting, then WEB_DL_PROXY.
  return process.env[`WEB_DL_PROXY_${hostKey(host)}`] || webdlConfig().proxy || undefined;
}

/** Fresh-browser attempts per resolve (2 by default: a Turnstile that failed once rarely takes on the same context). */
export const captureAttempts = () => Math.min(4, Math.max(1, Number(process.env.WEB_DL_CHALLENGE_ATTEMPTS) || 3));

/** Headless is the default. Only the exact value `false` opens a real window. */
export function headlessFrom(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() !== "false";
}

/**
 * A headed browser needs a display on Linux. Returns the one sentence to show when there is none, or null when the
 * launch can go ahead. Windows and macOS always have a desktop session.
 */
export function headedDisplayError(
  headless: boolean,
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): string | null {
  if (headless || platform !== "linux") return null;
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return null;
  return "A headed browser needs a display: set DISPLAY (a desktop session or Xvfb) or run with WEB_DL_HEADLESS=true.";
}

/** The Python that has playwright-captcha, patchright and playwright. `WEB_DL_PYTHON` wins; the old `CAMOUFOX_*` names still work. */
export const browserPython = () => process.env.WEB_DL_PYTHON || process.env.CAMOUFOX_PYTHON || "python3";
export const browserScript = () =>
  process.env.WEB_DL_SCRIPT || process.env.CAMOUFOX_SCRIPT || path.join(process.cwd(), "scripts", "browser", "capture.py");

/** A running capture: its result, and the way to send a click into the same browser. */
export interface CaptureSession {
  result: Promise<CaptureResult>;
  /** Send a click point (fractions of the frame) to the paused calibration session. */
  click: (point: { x: number; y: number }) => void;
  /** Close the browser now. */
  stop: () => void;
}

/**
 * Run one capture and keep the stdin pipe open, so a calibration session can send clicks while the browser is paused.
 * `result` resolves exactly like `capturePage`.
 */
export function startCaptureSession(opts: CaptureOptions): CaptureSession {
  const inner = runCapture(opts);
  return { result: inner.result, click: (point) => inner.send({ type: "click", ...point }), stop: inner.stop };
}

/** Run one capture. Rejects with WebdlError when the sidecar is missing or the browser could not start. */
export async function capturePage(opts: CaptureOptions): Promise<CaptureResult> {
  return runCapture(opts).result;
}

/** One capture, wired to its sidecar process. */
function runCapture(opts: CaptureOptions): { result: Promise<CaptureResult>; send: (line: object) => void; stop: () => void } {
  let send: (line: object) => void = () => {};
  let stop: () => void = () => {};
  const result = (async (): Promise<CaptureResult> => {
  const fixture = process.env.WEB_DL_FIXTURE;
  if (fixture) return readFixture(fixture);

  if (process.env.WEB_DL_ENGINE === "off") {
    throw new WebdlError("The browser engine is turned off (WEB_DL_ENGINE=off).", 503, "engine-off");
  }

  const timeoutMs = opts.timeoutMs ?? (Number(process.env.WEB_DL_TIMEOUT_MS) || DEFAULT_TIMEOUT);
  const attempts = opts.attempts ?? captureAttempts();
  // The admin setting wins over WEB_DL_HEADLESS, and it is read per capture: a change applies to the next row.
  const headless = opts.headless ?? webdlConfig().headless;
  const noDisplay = headedDisplayError(headless);
  if (noDisplay) throw new WebdlError(noDisplay, 503, "no-display");
  // The browser-start guard: a box that cannot hold one browser fails here, in one sentence, before anything is spawned.
  const small = boxProblem(readBoxSize(), headless);
  if (small) throw new WebdlError(small, 507, "box-too-small");
  const job = {
    url: opts.pageUrl,
    host: opts.host,
    timeoutMs,
    attempts,
    deadlineMs: opts.deadlineMs ?? 0,
    headless,
    proxy: opts.proxy ?? proxyForHost(opts.host) ?? null,
    clickText: opts.clickText ?? [],
    settleMs: opts.settleMs ?? 5000,
    jsonUrls: opts.json ?? [],
    catalogue: opts.catalogue ?? null,
    follow: opts.follow ?? false,
    cookies: opts.cookies ?? "",
    userAgent: opts.userAgent ?? "",
    strategies: opts.strategies ?? [],
    frames: opts.frames ?? false,
    calibration: opts.calibration ?? null,
    calibrationAfter: opts.calibrationAfter ?? false,
    calibrate: opts.calibrate ?? null,
    handoffMs: opts.handoffMs ?? 0,
    challengeClickMs: opts.challengeClickMs ?? 0,
    challengeOuterMs: opts.challengeOuterMs ?? challengeOuterMs(),
    generic: opts.generic ?? false,
    playMs: opts.playMs ?? 0,
    embed: opts.embed ?? false,
    humanize: process.env.WEB_DL_HUMANIZE !== "false",
    locale: process.env.WEB_DL_LOCALE || "en-US",
  };

  // Own process group: a stop must kill the Python sidecar *and* the Chromium browser it started, never leave one behind.
  // The sidecar reads NOPECHA_KEY and NOPECHA_EXT_PATH from its environment (legacy fields; Chromium loads no addon).
  // `webdlSidecarEnv` never puts the key anywhere else.
  const child = spawn(browserPython(), [browserScript()], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: webdlSidecarEnv(process.env, webdlConfig()),
  });
  const killTree = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const requests: CapturedRequest[] = [];
  const log: string[] = [];
  let html = "";
  let finalUrl = opts.pageUrl;
  let title = "";
  let userAgent = "";
  let cookies = "";
  let challenge: CaptureResult["challenge"] = "unknown";
  let challengeClicked = false;
  let challengeInfo: ChallengeInfo | undefined;
  // The page's own classification (`self` = a spinner only, `widget` = a tick box): the sidecar sends it with the
  // challenge events, and a row repeats it in plain words.
  let challengeKind: ChallengeInfo["kind"] | undefined;
  let challengeNote: string | undefined;
  let bodyText = "";
  let nopecha: CaptureResult["nopecha"];
  let stage: CaptureStage | null = null;
  let stderr = "";
  let failure: string | null = null;
  // The sidecar's own report: which display it uses, and whether the browser process ever came up.
  let start: SidecarStart | null = null;
  let browserStarted = false;
  let exitCode: number | null = null;
  let exitBySignal: string | null = null;
  /** The ending, built once the process is gone. Every failure sentence is made from it. */
  const endingOf = (): SidecarEnding => ({
    code: exitCode,
    signal: exitBySignal,
    stderr: stderrTail(stderr),
    display: start?.display ?? process.env.DISPLAY ?? null,
    headless: start?.headless ?? (opts.headless ?? webdlConfig().headless),
    browserStarted,
    stage: stage?.stage ?? null,
  });
  let calibrationUsed: CaptureResult["calibrationUsed"];
  let calibrationCleared: CaptureResult["calibrationCleared"];
  let frameError: string | null = null;
  let recovery: string | null = null;
  let catalogueRead: CatalogueRead | undefined;
  let followResult: FollowResult | undefined;
  let embedResult: EmbedResult | undefined;
  const json: CapturedJson[] = [];

  // One attempt can use the whole timeout; every retry needs its own time before this kill switch fires.
  // A capture with a total deadline stops at that deadline (plus a short grace for the sidecar to exit), not once per
  // attempt: a blocked source link must answer in its budget, never a minute later.
  // A handoff keeps the same browser open on purpose: its time counts on top of the capture budget, never instead of it.
  const handoffBudget = Math.max(0, opts.handoffMs ?? 0);
  const budgetMs = (opts.deadlineMs ? opts.deadlineMs + 20_000 : timeoutMs * attempts + 30_000) + handoffBudget;
  const onAbort = () => {
    failure = failure ?? "the run was stopped";
    killTree();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  const killTimer = setTimeout(() => {
    failure = failure ?? `the browser did not finish within ${Math.round(budgetMs / 1000)} s (${attempts} attempt(s))`;
    killTree();
  }, budgetMs);

  await new Promise<void>((resolve, reject) => {
    const onFail = (e: NodeJS.ErrnoException) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(
        e.code === "ENOENT"
          ? new WebdlError(
              `The browser sidecar is not installed (tried "${browserPython()} ${browserScript()}"). See docs/DOWNLOADER.md; everything else in Rift works without it.`,
              503,
              "engine-unavailable",
            )
          : e,
      );
    };
    child.once("error", onFail);
    child.stdin.on("error", () => {});
    // One line, then the pipe stays open: a calibration session sends its clicks on it. The sidecar exits when it is done.
    child.stdin.write(`${JSON.stringify(job)}\n`);
    send = (line: object) => {
      if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(line)}\n`);
    };
    stop = killTree;

    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        switch (ev.type) {
          case "start":
            // The sidecar says which display it will use before it does anything else.
            start = { display: ev.display ? String(ev.display) : null, headless: Boolean(ev.headless) };
            log.push(`sidecar start: display ${start.display ?? "not set"} (${start.headless ? "headless" : "headed"})`);
            break;
          case "browser":
            browserStarted = Boolean(ev.started);
            log.push(browserStarted ? "the browser process started" : "the browser process did not start");
            break;
          case "log":
            log.push(String(ev.message));
            break;
          case "challenge": {
            challenge = (ev.state as CaptureResult["challenge"]) ?? "unknown";
            if (ev.kind) challengeKind = String(ev.kind) as ChallengeInfo["kind"];
            if (ev.note) challengeNote = String(ev.note);
            // A row hears the classification at once: its note says which page it is while the wait still runs.
            if (ev.note && opts.onChallenge) {
              try {
                opts.onChallenge({ kind: challengeKind, note: String(ev.note) });
              } catch {
                // A row that cannot write its note must never stop the capture.
              }
            }
            // The last event of a capture carries the outcome and its duration.
            if (ev.how) {
              challengeInfo = {
                state: challenge,
                how: ev.how as ChallengeInfo["how"],
                seconds: Number(ev.seconds ?? 0),
                ...(challengeKind ? { kind: challengeKind } : {}),
                ...(challengeNote ? { note: challengeNote } : {}),
                ...(Number(ev.clicks ?? 0) > 0 ? { clicks: Number(ev.clicks) } : {}),
                ...(Number(ev.rounds ?? 0) > 0 ? { rounds: Number(ev.rounds) } : {}),
                ...(Number(ev.moves ?? 0) > 0 ? { moves: Number(ev.moves) } : {}),
                ...(ev.motion ? { motion: String(ev.motion) } : {}),
                ...(ev.summary ? { summary: String(ev.summary) } : {}),
                ...(aimOf(ev.aim) ? { aim: aimOf(ev.aim) } : {}),
                ...(ev.press ? { press: String(ev.press) } : {}),
                ...(ev.checked === null || typeof ev.checked === "boolean" ? { checked: ev.checked as boolean | null } : {}),
                ...(typeof ev.token === "boolean" ? { token: ev.token } : {}),
                ...(ev.escalation ? { escalation: String(ev.escalation) } : {}),
              };
              log.push(`challenge: ${challengeInfo.how} in ${challengeInfo.seconds} s`);
            } else {
              if (challengeNote) log.push(`challenge: ${challengeNote}`);
              else log.push(`challenge: ${challenge}`);
            }
            break;
          }
          case "solver":
            log.push(`solver: ${String(ev.state ?? "unknown")}${ev.detail ? ` (${String(ev.detail)})` : ""}`);
            break;
          case "request":
            requests.push({
              url: String(ev.url),
              method: String(ev.method ?? "GET"),
              status: Number(ev.status ?? 0),
              resourceType: ev.resourceType ? String(ev.resourceType) : undefined,
              requestHeaders: (ev.requestHeaders as Record<string, string>) ?? {},
              responseHeaders: (ev.responseHeaders as Record<string, string>) ?? undefined,
              body: ev.body ? String(ev.body) : undefined,
              contentType: ev.contentType ? String(ev.contentType) : undefined,
              bytes: ev.bytes === undefined ? undefined : Number(ev.bytes),
              redirectedFrom: ev.redirectedFrom ? String(ev.redirectedFrom) : undefined,
              at: Number(ev.at ?? 0),
            });
            break;
          case "page":
            html = String(ev.html ?? "");
            title = String(ev.title ?? "");
            finalUrl = String(ev.finalUrl ?? finalUrl);
            userAgent = String(ev.userAgent ?? "");
            challenge = (ev.challenge as CaptureResult["challenge"]) ?? challenge;
            challengeClicked = Boolean(ev.challengeClicked);
            bodyText = String(ev.bodyText ?? "");
            {
              const fromPage = ev.stage as CaptureStage | null | undefined;
              if (fromPage && (fromPage.stage === "nav" || fromPage.stage === "challenge" || fromPage.stage === "extraction")) {
                stage = { stage: fromPage.stage, url: String(fromPage.url ?? finalUrl), reason: String(fromPage.reason ?? "") };
              }
            }
            break;
          case "cookies":
            cookies = String(ev.value ?? "");
            break;
          case "catalogue":
            // One source read, reported in stages: the search, then the item page. The last event wins, and a stage that
            // failed still carries the page it saw, so the caller can say why instead of an empty answer.
            catalogueRead = {
              stage: String(ev.stage ?? "error") as CatalogueRead["stage"],
              query: String(ev.query ?? ""),
              year: ev.year === null || ev.year === undefined ? null : Number(ev.year),
              url: String(ev.url ?? ""),
              pageTitle: String(ev.pageTitle ?? ""),
              results: Array.isArray(ev.results)
                ? (ev.results as Record<string, unknown>[]).map((r) => ({ url: String(r.url ?? ""), title: String(r.title ?? "") }))
                : [],
              chosen: String(ev.chosen ?? ""),
              chosenTitle: String(ev.chosenTitle ?? ""),
              rows: Array.isArray(ev.rows)
                ? (ev.rows as Record<string, unknown>[]).map((r) => ({
                    version: r.version === null || r.version === undefined ? null : String(r.version),
                    host: String(r.host ?? ""),
                    hostId: Number.isFinite(Number(r.hostId)) ? Number(r.hostId) : null,
                    quality: r.quality ? String(r.quality) : null,
                    views: r.views ? String(r.views) : null,
                    href: String(r.href ?? ""),
                    key: String(r.key ?? ""),
                  }))
                : [],
              headline: ev.headline ? String(ev.headline) : undefined,
              total: ev.total === undefined ? undefined : Number(ev.total),
              filled: ev.filled === undefined ? undefined : Number(ev.filled),
              error: ev.error ? String(ev.error) : undefined,
              seconds: Number(ev.seconds ?? 0),
            };
            log.push(
              `catalogue ${catalogueRead.stage}: ${catalogueRead.chosen || "no match"}` +
                (catalogueRead.error ? ` (${catalogueRead.error})` : "") +
                (catalogueRead.total !== undefined ? `, ${catalogueRead.filled ?? 0}/${catalogueRead.total} row(s) linked` : ""),
            );
            break;
          case "follow":
            followResult = {
              url: String(ev.url ?? opts.pageUrl),
              finalUrl: String(ev.finalUrl ?? ""),
              redirected: Boolean(ev.redirected),
              challenge: String(ev.challenge ?? "unknown"),
              seconds: Number(ev.seconds ?? 0),
            };
            log.push(
              followResult.redirected
                ? `the redirect page reached ${followResult.finalUrl} after ${followResult.seconds} s`
                : `the redirect page never left ${followResult.url} (challenge ${followResult.challenge})`,
            );
            break;
          case "embed": {
            const strings = (value: unknown): string[] =>
              Array.isArray(value) ? value.map((v) => String(v ?? "")).filter((v) => v.trim().length > 0) : [];
            embedResult = {
              url: String(ev.url ?? opts.pageUrl),
              frames: strings(ev.frames),
              iframes: strings(ev.iframes),
              requests: Array.isArray(ev.requests)
                ? (ev.requests as Record<string, unknown>[])
                    .map((r) => ({
                      url: String(r.url ?? ""),
                      ...(r.method ? { method: String(r.method) } : {}),
                      ...(r.resourceType ? { resourceType: String(r.resourceType) } : {}),
                      ...(r.status !== undefined ? { status: Number(r.status) } : {}),
                      ...(r.contentType ? { contentType: String(r.contentType) } : {}),
                    }))
                    .filter((r) => r.url.trim().length > 0)
                : [],
            };
            break;
          }
          case "json":
            json.push({
              url: String(ev.url),
              status: Number(ev.status ?? 0),
              body: String(ev.body ?? ""),
              contentType: ev.contentType ? String(ev.contentType) : undefined,
              strategy: ev.strategy ? String(ev.strategy) : undefined,
            });
            break;
          case "strategy":
            log.push(`strategy ${ev.name}: ${ev.outcome}`);
            break;
          case "calibrate": {
            log.push(`calibration: ${String(ev.phase ?? "?")}`);
            // A real click on the shared screen comes with the spot it landed on: the page sends it as page fractions,
            // the same units a saved calibration uses.
            const raw = ev.point as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined;
            const px = raw ? Number(raw.x) : NaN;
            const py = raw ? Number(raw.y) : NaN;
            const point =
              raw && Number.isFinite(px) && Number.isFinite(py) && px >= 0 && px <= 1 && py >= 0 && py <= 1
                ? { x: px, y: py, width: Number(raw.width) || 0, height: Number(raw.height) || 0 }
                : undefined;
            opts.onCalibrate?.({
              phase: String(ev.phase ?? ""),
              url: String(ev.url ?? ""),
              purpose: ev.purpose ? String(ev.purpose) : undefined,
              reason: ev.reason ? String(ev.reason) : undefined,
              point,
              source: ev.source === "vnc" ? "vnc" : undefined,
            });
            break;
          }
          case "calibration":
            calibrationUsed = ev.used === "extract" ? "extract" : "challenge";
            if (typeof ev.cleared === "boolean") calibrationCleared = ev.cleared;
            log.push(
              `a saved calibration was applied (${calibrationUsed})` +
                (typeof ev.cleared === "boolean" ? `, the page ${ev.cleared ? "cleared" : "stayed a challenge"}` : ""),
            );
            break;
          case "handoff": {
            const phase = String(ev.phase ?? "") as HandoffEvent["phase"];
            const event: HandoffEvent = {
              phase,
              url: String(ev.url ?? finalUrl),
              purpose: ev.purpose === "challenge" || ev.purpose === "extract" ? ev.purpose : undefined,
              secondsLeft: Number(ev.secondsLeft ?? 0),
              seconds: ev.seconds === undefined ? undefined : Number(ev.seconds),
              reason: ev.reason ? String(ev.reason) : undefined,
              frame: ev.frame ? { data: String(ev.frame), url: String(ev.url ?? finalUrl) } : undefined,
            };
            log.push(`handoff: ${phase}${event.reason ? ` (${event.reason})` : ""}`);
            opts.onHandoff?.(event);
            break;
          }
          case "frame":
            if (ev.data) {
              // A working shot clears an older failure: the panel shows the picture, not a stale reason.
              frameError = null;
              opts.onFrame?.({ data: String(ev.data), url: String(ev.url ?? "") });
            }
            break;
          case "frame-error": {
            const why = String(ev.error ?? "").trim() || "unknown reason";
            if (why !== frameError) {
              frameError = why;
              log.push(`frame capture failed: ${why}`);
              opts.onFrameError?.(why);
            }
            break;
          }
          case "page-lost": {
            // One line the moment a page, its context or its browser is seen closed. The sidecar sends the browser's exit
            // code and the end of its stderr, so a browser the container killed is not read as a page that moved on.
            const what = String(ev.what ?? "page");
            const running =
              ev.running === true
                ? "the browser was still running"
                : ev.running === false
                  ? "the browser was not running"
                  : "the browser's state was not read";
            const code = ev.code === null || ev.code === undefined ? "" : `, exit code ${String(ev.code)}`;
            const tail = String(ev.stderr ?? "")
              .trim()
              .split("\n")
              .filter(Boolean)
              .slice(-2)
              .join(" | ");
            log.push(
              `page lost: the ${what} closed${ev.url ? ` at ${String(ev.url)}` : ""} (${running}${code})` +
                `${ev.reason ? `; ${String(ev.reason)}` : ""}${tail ? ` — stderr: ${tail}` : ""}`,
            );
            break;
          }
          case "recovery": {
            // The row says what the run did about the loss, and how many times this job has done it.
            const relaunches = Number(ev.relaunches ?? 0);
            const reopens = Number(ev.reopens ?? 0);
            const cap = Number(ev.cap ?? 0);
            recovery =
              ev.mode === "relaunch"
                ? `page lost: a new browser was launched (${relaunches} of ${cap} for this row), back to the same URL`
                : `page lost: a fresh page was opened in the same browser (${reopens} of ${cap} for this row)`;
            log.push(recovery);
            break;
          }
          case "stage": {
            const name = String(ev.stage ?? "");
            if (name === "nav" || name === "challenge" || name === "extraction") {
              stage = { stage: name, url: String(ev.url ?? finalUrl), reason: String(ev.reason ?? "") };
              log.push(`stage ${stage.stage} (${stage.url}): ${stage.reason}`);
            }
            break;
          }
          case "nopecha":
            nopecha = {
              loaded: Boolean(ev.loaded),
              keySet: String(ev.keySet ?? "skipped"),
              detail: ev.detail ? String(ev.detail) : undefined,
              ...(ev.skipped ? { skipped: true } : {}),
            };
            // The sidecar already logs both lines; this keeps the state on the result for the caller.
            break;
          case "error":
            failure = String(ev.message ?? "unknown error");
            break;
          default:
            break;
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      // Keep a long tail: the last 20 lines are what names a real cause (an import error, a missing library, OOM noise).
      stderr = (stderr + chunk.toString("utf8")).slice(-20_000);
    });
    child.once("close", (code, signal) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      exitCode = code;
      exitBySignal = signal ?? null;
      if ((code !== 0 || signal) && !requests.length && !html && !json.length && !catalogueRead && !followResult && !embedResult) {
        const ending = endingOf();
        const reason = failure ?? stage?.reason ?? null;
        const error = new WebdlError(sidecarFailureText({ ending, url: opts.pageUrl, stageReason: reason }), 502, "engine-failed");
        // The row note keeps the same tail, so a long stderr is never dropped on the floor.
        (error as WebdlError & { ending?: SidecarEnding }).ending = ending;
        return reject(error);
      }
      resolve();
    });
  });

  if (!html && !requests.length && !json.length && !catalogueRead && !followResult && !embedResult) {
    const ending = endingOf();
    // The stage is written inside the event handler, so read it through a wider type here (TypeScript narrows it to null).
    const reached = stage as unknown as CaptureStage | null;
    const error = new WebdlError(
      sidecarFailureText({ ending, url: opts.pageUrl, stageReason: failure ?? reached?.reason ?? "the sidecar sent nothing" }),
      502,
      "empty-capture",
    );
    (error as WebdlError & { ending?: SidecarEnding }).ending = ending;
    throw error;
  }

  return { finalUrl, title, html, requests, userAgent, cookies, challenge, challengeClicked, challengeInfo, bodyText, log, json, nopecha, calibrationUsed, calibrationCleared, frameError, recovery, stage, ending: endingOf(), ...(catalogueRead ? { catalogue: catalogueRead } : {}), ...(followResult ? { followed: followResult } : {}), ...(embedResult ? { embed: embedResult } : {}) };
  })();
  return { result, send: (line) => send(line), stop: () => stop() };
}

/** Read a saved capture (same shape capture.py emits) instead of driving a browser. Used by the CLI and live debugging. */
async function readFixture(file: string): Promise<CaptureResult> {
  const raw = JSON.parse(await readFile(path.resolve(file), "utf8")) as Partial<CaptureResult>;
  return {
    finalUrl: raw.finalUrl ?? "",
    title: raw.title ?? "",
    html: raw.html ?? "",
    requests: raw.requests ?? [],
    userAgent: raw.userAgent ?? "",
    cookies: raw.cookies ?? "",
    challenge: raw.challenge ?? "unknown",
    challengeClicked: raw.challengeClicked,
    bodyText: raw.bodyText,
    log: raw.log ?? [`fixture: ${file}`],
    json: raw.json ?? [],
    ...(raw.embed ? { embed: raw.embed } : {}),
  };
}

/**
 * The old NopeCHA Firefox addon fields still exist in settings for compatibility, but the Chromium browser loads no
 * addons: playwright-captcha's ClickSolver handles Cloudflare challenges instead. Never claims an addon is loaded.
 */
export function nopechaStatus(): { loaded: boolean; detail: string } {
  const config = webdlConfig();
  if (!config.nopechaKey.trim()) return { loaded: false, detail: "not used (Chromium loads no browser addon; playwright-captcha handles challenges)" };
  return { loaded: false, detail: "not used (the NopeCHA addon is not part of this image; playwright-captcha handles challenges)" };
}

/** The package versions the browser sidecar reports, or why the browser cannot run. */
export const BROWSER_PROBE_SCRIPT =
  "import importlib.metadata as m, sys\n" +
  "out = []\n" +
  "for name in ('playwright-captcha', 'patchright', 'playwright'):\n" +
  "    try:\n" +
  "        import importlib\n" +
  "        importlib.import_module(name.replace('-', '_'))\n" +
  "        out.append(f'{name} {m.version(name)}')\n" +
  "    except Exception:\n" +
  "        pass\n" +
  "if not any(x.startswith('playwright-captcha ') for x in out):\n" +
  "    print('playwright-captcha is not installed')\n" +
  "    sys.exit(1)\n" +
  "print(' · '.join(out))\n";

export async function engineStatus(): Promise<{ available: boolean; detail: string }> {
  if (process.env.WEB_DL_FIXTURE) return { available: true, detail: `fixture mode: ${process.env.WEB_DL_FIXTURE}` };
  if (process.env.WEB_DL_ENGINE === "off") return { available: false, detail: "turned off with WEB_DL_ENGINE=off" };
  return new Promise((resolve) => {
    const child = spawn(browserPython(), ["-c", BROWSER_PROBE_SCRIPT], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (err += c.toString()));
    child.once("error", () => resolve({ available: false, detail: `python not found (${browserPython()})` }));
    child.once("close", (code) => {
      const line = out.trim().split("\n")[0]?.trim() ?? "";
      if (code === 0 && line) return resolve({ available: true, detail: line });
      const why = line || err.trim().split("\n").slice(-1)[0]?.trim() || "the browser Python packages are not installed";
      resolve({ available: false, detail: why });
    });
  });
}
