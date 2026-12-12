/**
 * Camoufox sidecar driver.
 *
 * Node spawns `scripts/camoufox/capture.py` with a JSON job on stdin. The script opens the page in Camoufox (patched
 * Firefox with a realistic fingerprint and humanized input), waits for the challenge, clicks the turnstile when it is
 * there, and streams one NDJSON line per event on stdout. We keep every media request with the headers needed to replay
 * it. Nothing else in the app depends on Python: without the sidecar the rest of Rift builds and runs, and this module
 * throws a clear "engine unavailable" error.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CapturedRequest, ChallengeInfo } from "./types";
import { WebdlError } from "./types";

export interface CaptureOptions {
  pageUrl: string;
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
   * Live calibration: pause at the point the owner must click (`challenge` on the challenge page, `extract` when no video
   * link came out). The page sends the click point with `click()`; the same browser continues from it.
   */
  calibrate?: "challenge" | "extract";
  /** A calibration session changed phase (waiting for a click, clicked, rejected, timed out). */
  onCalibrate?: (event: { phase: string; url: string; purpose?: string; reason?: string }) => void;
  /**
   * Pause a real job on the page and wait for the owner's click (0 = off). The page stays open, so after a click that
   * works the same page gives the media request and the HTML: the job carries on where it stopped.
   */
  handoffMs?: number;
  /** The handoff changed phase: waiting (with the frame), clicked, cleared, rejected or timeout. */
  onHandoff?: (event: HandoffEvent) => void;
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
 * The one sentence a failed capture gives: `stage extraction (https://…): page had no player and no challenge`. A bare
 * `Camoufox exited with code null` tells the owner nothing, so the stage always leads and the exit detail only follows.
 */
export function captureFailureText(
  stage: CaptureStage | null | undefined,
  fallback: string | null | undefined,
  url: string,
  exitCode?: number | null,
): string {
  const tail = (fallback ?? "").trim();
  if (stage) {
    const extra = exitCode !== null && exitCode !== undefined ? ` (browser exit code ${exitCode})` : "";
    return `stage ${stage.stage} (${stage.url || url}): ${stage.reason}${extra}`;
  }
  if (tail) return `browser exited without a result (${tail}) — url ${url}`;
  return `browser exited without a result — url ${url}`;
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
  /** NopeCHA addon state: was it in the browser, and did it take the key. */
  nopecha?: { loaded: boolean; keySet: string; detail?: string };
  /** Why the last screenshot failed (null = the shots worked or none were asked for). */
  frameError?: string | null;
  /** A saved click really ran in this capture, and what it was for. */
  calibrationUsed?: "challenge" | "extract";
  /** Where the capture died (nav, challenge, extraction), with the URL and a plain reason. Never a bare exit code. */
  stage?: CaptureStage | null;
}

const DEFAULT_TIMEOUT = 90_000;

/** Extra headers/lines a host needs are not our business: only the proxy can be set per host. */
const hostKey = (host: string) => host.replace(/[^a-z0-9]/gi, "_").toUpperCase();

/**
 * Proxy for one host. `WEB_DL_PROXY_<HOST>` wins over `WEB_DL_PROXY`, so a residential IP can be used only where the host
 * blocks datacenter ranges (for example `WEB_DL_PROXY_VOE=http://user:pass@host:port`).
 */
export function proxyForHost(host: string): string | undefined {
  return process.env[`WEB_DL_PROXY_${hostKey(host)}`] || process.env.WEB_DL_PROXY || undefined;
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

export const camoufoxPython = () => process.env.CAMOUFOX_PYTHON || "python3";
export const camoufoxScript = () => process.env.CAMOUFOX_SCRIPT || path.join(process.cwd(), "scripts", "camoufox", "capture.py");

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
  const headless = opts.headless ?? headlessFrom(process.env.WEB_DL_HEADLESS);
  const noDisplay = headedDisplayError(headless);
  if (noDisplay) throw new WebdlError(noDisplay, 503, "no-display");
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
    cookies: opts.cookies ?? "",
    userAgent: opts.userAgent ?? "",
    strategies: opts.strategies ?? [],
    frames: opts.frames ?? false,
    calibration: opts.calibration ?? null,
    calibrate: opts.calibrate ?? null,
    handoffMs: opts.handoffMs ?? 0,
    humanize: process.env.WEB_DL_HUMANIZE !== "false",
    locale: process.env.WEB_DL_LOCALE || "en-US",
  };

  // Own process group: a stop must kill the Python sidecar *and* the Camoufox browser it started, never leave one behind.
  const child = spawn(camoufoxPython(), [camoufoxScript()], { stdio: ["pipe", "pipe", "pipe"], detached: true });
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
  let bodyText = "";
  let nopecha: CaptureResult["nopecha"];
  let stage: CaptureStage | null = null;
  let stderr = "";
  let failure: string | null = null;
  let calibrationUsed: CaptureResult["calibrationUsed"];
  let frameError: string | null = null;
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
              `The Camoufox sidecar is not installed (tried "${camoufoxPython()} ${camoufoxScript()}"). See docs/DOWNLOADER.md; everything else in Rift works without it.`,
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
          case "log":
            log.push(String(ev.message));
            break;
          case "challenge": {
            challenge = (ev.state as CaptureResult["challenge"]) ?? "unknown";
            // The last event of a capture carries the outcome and its duration.
            if (ev.how) {
              challengeInfo = {
                state: challenge,
                how: ev.how as ChallengeInfo["how"],
                seconds: Number(ev.seconds ?? 0),
              };
              log.push(`challenge: ${challengeInfo.how} in ${challengeInfo.seconds} s`);
            } else {
              log.push(`challenge: ${challenge}`);
            }
            break;
          }
          case "request":
            requests.push({
              url: String(ev.url),
              method: String(ev.method ?? "GET"),
              status: Number(ev.status ?? 0),
              resourceType: ev.resourceType ? String(ev.resourceType) : undefined,
              requestHeaders: (ev.requestHeaders as Record<string, string>) ?? {},
              responseHeaders: (ev.responseHeaders as Record<string, string>) ?? undefined,
              body: ev.body ? String(ev.body) : undefined,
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
          case "calibrate":
            log.push(`calibration: ${String(ev.phase ?? "?")}`);
            opts.onCalibrate?.({
              phase: String(ev.phase ?? ""),
              url: String(ev.url ?? ""),
              purpose: ev.purpose ? String(ev.purpose) : undefined,
              reason: ev.reason ? String(ev.reason) : undefined,
            });
            break;
          case "calibration":
            calibrationUsed = ev.used === "extract" ? "extract" : "challenge";
            log.push(`a saved calibration was applied (${calibrationUsed})`);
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
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    child.once("close", (code) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (code !== 0 && !requests.length && !html && !json.length) {
        const tail = stderr.trim().split("\n").slice(-4).join(" | ");
        // The stage leads the sentence; the exit code is a suffix, never the whole reason.
        return reject(new WebdlError(captureFailureText(stage, failure ?? tail, opts.pageUrl, code), 502, "engine-failed"));
      }
      resolve();
    });
  });

  if (!html && !requests.length && !json.length) {
    throw new WebdlError(captureFailureText(stage, failure ?? "empty capture", opts.pageUrl), 502, "empty-capture");
  }

  return { finalUrl, title, html, requests, userAgent, cookies, challenge, challengeClicked, challengeInfo, bodyText, log, json, nopecha, calibrationUsed, frameError, stage };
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
  };
}

/** Is the sidecar installed? (One short Python import check.) */
/**
 * Is the NopeCHA addon usable here? No browser needed: the key and the unpacked addon folder are enough. The self-check
 * environment block prints this, because a missing addon is a common reason an image challenge stays unsolved.
 */
export function nopechaStatus(): { loaded: boolean; detail: string } {
  const path = (process.env.NOPECHA_EXT_PATH || "/opt/camoufox-addons/noptcha").trim();
  const key = (process.env.NOPECHA_KEY || "").trim();
  if (!key) return { loaded: false, detail: `not loaded (NOPECHA_KEY is not set) · addon folder ${path}` };
  if (!existsSync(`${path}/manifest.json`)) return { loaded: false, detail: `not loaded (no manifest.json in ${path})` };
  return { loaded: true, detail: `loaded from ${path}` };
}

export async function engineStatus(): Promise<{ available: boolean; detail: string }> {
  if (process.env.WEB_DL_FIXTURE) return { available: true, detail: `fixture mode: ${process.env.WEB_DL_FIXTURE}` };
  if (process.env.WEB_DL_ENGINE === "off") return { available: false, detail: "turned off with WEB_DL_ENGINE=off" };
  return new Promise((resolve) => {
    const child = spawn(camoufoxPython(), ["-c", "import camoufox; print(camoufox.__version__)"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.once("error", () => resolve({ available: false, detail: `python not found (${camoufoxPython()})` }));
    child.once("close", (code) =>
      resolve(
        code === 0
          ? { available: true, detail: `camoufox ${out.trim()}` }
          : { available: false, detail: "the camoufox Python package is not installed" },
      ),
    );
  });
}
