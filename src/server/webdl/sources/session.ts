/**
 * Ordered strategies for one source API request, and the per-process session that makes the second call cheap.
 *
 *   0. saved clearance  the `cf_clearance` pair the admin pasted in Settings (or WEB_DL_CLEARANCE) is only seeded into
 *                       the browser context, with the user agent it was solved with: it is never the route by itself.
 *                       A 401/403 answer deletes the pair, and the browser runs once more without it.
 *   1. same-context     the browser that passed the challenge stays open; load the origin root, then fetch the URL in
 *                       that page with `credentials: "include"`, a referrer and `mode: "same-origin"`.
 *   2. clearance-http   export the cookies (cf_clearance, __cf_bm, …) and the browser user agent, then ask from Node as
 *                       a plain request with a full browser header set. Cheapest, and the one that usually works.
 *   3. navigate         load the URL in the tab itself and read the rendered JSON, with the challenge retry.
 *   4. persist          nothing worked: save the last body and headers to perf/webdl-<timestamp>/ and throw one clear error.
 *
 * The first JSON answer wins. A challenge page is never parsed and never turned into an empty server list.
 *
 * The source API sits behind the same Cloudflare wall as the host pages, so it now uses the same cleared session: the
 * owner's saved click for that host goes down first, a stalled challenge can be handed to him, and one retry with the
 * cookies that session exported asks again. A cleared answer is kept for the link TTL; a challenge page never is.
 */
import { capturePage, startCaptureSession, type CaptureOptions, type CaptureResult, type CaptureSession, type HandoffEvent } from "../engine";
import type { ChallengeInfo } from "../types";
import { clearanceRejected, getClearance, type Clearance } from "../clearance";
import { findCalibration, markCalibrationUsed, SOURCE_CALIBRATION_HOST, type SavedCalibration } from "../calibration";
import { isSourcePage, rememberSourceKey } from "./page";
import { defaultStore, getEntry, keys, putEntry, ttlFor, type CacheStore } from "../cache";
import { WebdlError, isWebdlError, type FrameSink } from "../types";
import { fetchWithClearance, persistSourceFailure } from "./http";
import { describeRequestFailure, proxyForSource } from "./errors";
import {
  cfsolveAvailable,
  cfsolveProfileUserAgent,
  cfsolveTimeoutMs,
  fetchWithCurlClearance,
  runCfsolve,
  sanitizeCfsolveText,
  type CfsolveRun,
} from "./cfsolve";
import { fetchFailureCause, fetchFailureText, isChallengeBody, sourceFailureText, type JsonResponse, type PageJson } from "./types";
import { CHALLENGE_IP_HINT, aimSentence, challengeKindNote, nopechaLine } from "../types";
import { maskSourceUrl } from "../mask";
import { webdlRaw } from "../config";

export type StrategyName = "same-context" | "clearance-http" | "navigate" | "cached-clearance";

export interface SourceJson extends JsonResponse {
  strategy: StrategyName;
  /** The saved `cf_clearance` pair was used for this answer. */
  clearance?: boolean;
}

/** What the browser does for one source API call: the page, the saved click, and an optional hand-off to the owner. */
export interface SourceCaptureOptions {
  url: string;
  origin: string;
  strategies: string[];
  cookies?: string;
  userAgent?: string;
  timeoutMs?: number;
  /** Ask the browser for screenshots (admin test mode). */
  frames?: boolean;
  onFrame?: (frame: { data: string; url: string }) => void;
  onFrameError?: (reason: string) => void;
  /** Pause a stalled challenge for the owner's click (0 = off), and the events it sends. */
  handoffMs?: number;
  onHandoff?: (event: HandoffEvent) => void;
  /** The owner's saved click for this host: the sidecar applies it before its own attempt. */
  calibration?: { x: number; y: number; purpose: "challenge" };
  /** How long the click path may take (`WEB_DL_SOURCE_CHALLENGE_MS`); a spinner-only page may use the whole budget. */
  challengeClickMs?: number;
  /** The page was classified: a row says which Cloudflare page it met while it waits. */
  onChallenge?: (info: { kind: ChallengeInfo["kind"]; note: string }) => void;
}

export interface SessionDeps {
  capture: (opts: SourceCaptureOptions) => Promise<CaptureResult>;
  http: (url: string, cookies: string, ua: string) => Promise<JsonResponse>;
  persist: (info: { url: string; status: number; body: string; log: string[] }) => Promise<string>;
  /** The challenge budget for the whole link call; defaults to `sourceChallengeBudgetMs()`, tests use a small value. */
  timeoutMs?: number;
  /** Screenshots for the admin test mode: the source step shows its own frame, or why the shot failed. */
  frames?: FrameSink;
  /** The saved pair (Settings or env); tests inject it. */
  clearance?: () => Promise<Clearance | null>;
  /** Delete the pair after a 401/403; tests inject it. */
  clear?: (status: number, url: string) => Promise<unknown>;
  /** Where the cleared link answer is kept; tests pass a memory store. */
  store?: CacheStore;
  /** Pause a stalled source challenge for the owner's click (0 = off), and the events it sends. */
  handoffMs?: number;
  onHandoff?: (event: HandoffEvent) => void;
  /**
   * A live capture session the caller keeps (a download row): it holds the page open, so the owner's forwarded click
   * reaches the same browser. Without it every source call is one-shot: no row can pause it.
   */
  session?: (opts: CaptureOptions) => CaptureSession;
  /** The page was classified: a row says which Cloudflare page it met while it waits. */
  onChallenge?: (info: { kind: ChallengeInfo["kind"]; note: string }) => void;
  /** The owner's saved click for a source URL (tests inject; the default reads the database). */
  savedClick?: (url: string) => Promise<SavedCalibration | null>;
  /** Count a saved click that really ran (tests inject; the default writes the database). */
  markUsed?: (id: string) => Promise<void>;
}

interface Session {
  cookies: string;
  userAgent: string;
  /** Strategy 2 already worked for this origin: try it first next time, without a browser. */
  plainHttp: boolean;
  at: number;
}

/** One cleared link answer, kept for the link TTL. JSON only: a challenge page never reaches this shape. */
interface CachedSourceAnswer {
  status: number;
  body: string;
  strategy: string;
  at: number;
}

const sessions = new Map<string, Session>();

/** Tests only: forget the clearance cache. */
export const forgetSourceSessions = (): void => void sessions.clear();
export const sourceSession = (origin: string): Session | undefined => sessions.get(origin);

/**
 * Is this answer no answer at all? A challenge page, a socket failure, or an empty body: all three mean the call has to
 * try again, and none of them is a JSON answer. A cleared challenge that leaves an empty page lands here too, and the
 * failure then says `cleared, page empty` instead of blaming the challenge.
 */
const challenged = (hit: { status: number; body: string } | undefined): boolean =>
  !hit || hit.status === 0 || isChallengeBody(hit.body, hit.status) || !hit.body.trim();

/**
 * Did a capture in this call really pass the challenge?
 *
 * This is evidence, not a verdict: a page can clear and then render nothing. It only decides which sentence a failure
 * gets — a cleared page that carried nothing is named `cleared, page empty`, never `unsolved` and never a solver failure.
 * The verdict `solved` itself needs a real answer: JSON from the endpoint, or real content on the page.
 */
export function clearedIn(
  caps: Array<CaptureResult | null | undefined>,
): NonNullable<CaptureResult["challengeInfo"]> | null {
  for (const cap of caps) {
    const info = cap?.challengeInfo;
    if (info && info.state === "solved") return info;
  }
  return null;
}

/** The one sentence for a challenge that cleared and left an empty page: the page's own facts, and no blame on the solver. */
export function clearedEmptyError(
  url: string,
  facts: { status: number; contentType?: string; body: string },
  info: NonNullable<CaptureResult["challengeInfo"]>,
  note = "",
): WebdlError {
  // The solver note goes first, so a row cut at 300 characters still names cfsolve and its result.
  const lead = note ? `${note} — ` : "";
  // The challenge passed and then the browser's own request failed at network level: that is not an empty page.
  const cause = fetchFailureCause(facts);
  if (cause) {
    return new WebdlError(
      `${lead}${fetchFailureText(url, cause)} · the challenge passed (${info.how} in ${info.seconds} s), then the request failed`,
      502,
      "source-fetch-failed",
    );
  }
  return new WebdlError(
    `${lead}${sourceFailureText({ kind: "cleared-empty", url, ...facts })} · the challenge passed (${info.how} in ${info.seconds} s)`,
    502,
    "source-cleared-empty",
  );
}

const describe = (hit: { status: number; body: string } | undefined): string => {
  if (!hit) return "no answer";
  if (hit.status === 0) {
    const cause = (hit.body ?? "").replace(/\s+/g, " ").trim() || "no reason was given";
    return `no HTTP answer (${cause})`;
  }
  const body = hit.body.trim();
  if (!body) return `HTTP ${hit.status}, empty body`;
  if (isChallengeBody(body, hit.status)) return `HTTP ${hit.status}, Cloudflare challenge page`;
  return `HTTP ${hit.status}, ${body.slice(0, 60).replace(/\s+/g, " ")}`;
};

/** The host name of a source URL, or "" when it is not a URL. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

/**
 * The owner's saved click for this source page, or null. Never throws: the source must still be asked when the database
 * cannot answer, and a saved click is only a shortcut.
 *
 * The source page has its own host name (`source`), so its point is found here and never by a host row. A point saved
 * under the page's plain domain by an older build still works. The pattern carries the domain, so a point made on one
 * source mirror is never used on another.
 */
async function savedClickFor(url: string): Promise<SavedCalibration | null> {
  rememberSourceKey(url);
  const host = hostOf(url);
  const names = isSourcePage(url) && host !== SOURCE_CALIBRATION_HOST ? [SOURCE_CALIBRATION_HOST, host] : [host];
  try {
    for (const name of names) {
      const hit = await findCalibration({ host: name, url, purpose: "challenge" });
      if (hit) return hit;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The two lines a source row says when the saved source click really ran. The first says the page cleared; the second
 * names the one setting that makes the next try longer, because a click that lands and still does not clear means the
 * browser stopped clicking too soon.
 */
export const SOURCE_CLICK_CLEARED = "used the saved source click: the page cleared";
export const SOURCE_CLICK_STILL_UP =
  "used the saved source click, but the challenge is still showing: raise the Cloudflare click budget in settings";

/**
 * How long the source API may spend clicking a page that shows a tick box before the call says `unsolved` and stops. A
 * challenge that a person can pass usually clears in a few seconds; a datacenter IP that Cloudflare will never let
 * through must not hold a run for two minutes. `WEB_DL_SOURCE_CHALLENGE_MS`, default 25 s, clamped to 5..90 s.
 */
export function sourceChallengeBudgetMs(raw: string | undefined = webdlRaw("sourceChallengeMs")): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 25_000;
  return Math.min(90_000, Math.max(5_000, n));
}

/**
 * How long a source page that only shows a spinner may take to clear itself. There is nothing to click, so the wait is
 * the whole answer: Cloudflare's own interstitial often takes 20-40 s on a slow connection. `WEB_DL_SOURCE_SELF_CHALLENGE_MS`,
 * default 90 s (the full clamp), clamped to 5..90 s.
 */
export function sourceSelfChallengeMs(raw: string | undefined = webdlRaw("sourceSelfChallengeMs")): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 90_000;
  return Math.min(90_000, Math.max(5_000, n));
}

/** The budget one source capture gets: a self-resolving interstitial may use its own (longer) wait. */
export function sourceCaptureBudgetMs(): number {
  return Math.max(sourceChallengeBudgetMs(), sourceSelfChallengeMs());
}

/**
 * The capture options for one source call, with the row's live session when the caller passed one down.
 *
 * `pageUrl` is the endpoint itself, path and query included: the browser was once sent to the origin root to pass the
 * challenge, so the owner watched `primesrc.me/` while the request was `/api/v1/l?key=…`. One attempt, because a second
 * browser after a kill needs the memory the first one lost.
 */
export function sourceCaptureOptions(opts: SourceCaptureOptions): CaptureOptions {
  return {
    pageUrl: opts.url,
    host: "source",
    json: [opts.url],
    strategies: opts.strategies,
    cookies: opts.cookies,
    userAgent: opts.userAgent,
    timeoutMs: opts.timeoutMs ?? sourceCaptureBudgetMs(),
    deadlineMs: opts.timeoutMs ?? sourceCaptureBudgetMs(),
    // The click path keeps its own budget: a page with a tick box is not given 90 s of clicking.
    challengeClickMs: opts.challengeClickMs ?? sourceChallengeBudgetMs(),
    attempts: 1,
    // A source page gets its saved click only after its own humanizer failed: never before the automatic attempt.
    calibrationAfter: true,
    frames: opts.frames,
    onFrame: opts.onFrame,
    onFrameError: opts.onFrameError,
    handoffMs: opts.handoffMs,
    onHandoff: opts.onHandoff,
    calibration: opts.calibration,
    onChallenge: opts.onChallenge,
  };
}

const captureFor = (deps: { capture?: SessionDeps["capture"]; session?: SessionDeps["session"] }): SessionDeps["capture"] =>
  deps.capture ??
  ((opts) => {
    const options = sourceCaptureOptions(opts);
    // A row keeps this handle: its click goes into the page that is already waiting, never a fresh one.
    const live = deps.session?.(options);
    return live ? live.result : capturePage(options);
  });

const rememberPair = (origin: string, cookies: string, userAgent: string): void => {
  if (!cookies.trim() && !userAgent.trim()) return;
  const previous = sessions.get(origin);
  sessions.set(origin, {
    cookies: cookies || previous?.cookies || "",
    userAgent: userAgent || previous?.userAgent || "",
    plainHttp: previous?.plainHttp ?? false,
    at: Date.now(),
  });
};

const remember = (origin: string, capture: CaptureResult): void => {
  rememberPair(origin, capture.cookies || "", capture.userAgent || "");
};

const readClearance = (deps: { clearance?: SessionDeps["clearance"] }) => (deps.clearance ?? (() => getClearance()))();
const dropClearance = (deps: { clear?: SessionDeps["clear"] }, status: number, url: string) =>
  (deps.clear ?? ((s: number, u: string) => clearanceRejected(s, u)))(status, url);

/**
 * A source API call that may happen inside a real page. cfsolve (the Rust solver) runs first when it is installed:
 * a plain request finds a JSON answer or a challenge, cfsolve clears the challenge page, and the URL is fetched again
 * with its clearance cookie and the matching UA/IP. When cfsolve is missing or fails, the browser path runs unchanged:
 * open the URL itself (that is where Cloudflare asks for the checkbox), clear the challenge, then read the answer from
 * the document or ask for it again inside the page (with EzSolver as the sidecar solver).
 * Cookies and UA come back so the caller can reuse them. A saved clearance pair is restored first; a 401/403 answer
 * deletes it and the normal challenge path runs once more without it.
 *
 * A challenge page gets the same treatment as a host page: the owner's saved click for this host goes down before the
 * automatic attempt, a stall can be handed to him, and the call is retried once with the cookies that run exported.
 * The cleared answer is kept for the link TTL; a challenge page is never kept.
 */
/** Echo the sidecar's EzSolver lines to the container log, so `[webdl]` shows when the solver was asked and what it said. */
function logSolver(cap: CaptureResult): void {
  for (const line of cap.log ?? []) {
    if (/^solver:/.test(String(line))) console.log(`[webdl] source: ${String(line)}`);
  }
}

export async function fetchJsonFromPage(
  url: string,
  deps: {
    capture?: SessionDeps["capture"];
    timeoutMs?: number;
    frames?: FrameSink;
    clearance?: SessionDeps["clearance"];
    clear?: SessionDeps["clear"];
    store?: CacheStore;
    /** Read and write the TTL cache; a test turns it off to count browser runs. */
    cache?: boolean;
    handoffMs?: number;
    onHandoff?: (event: HandoffEvent) => void;
    /** The page was classified: a row says which Cloudflare page it met while it waits. */
    onChallenge?: SessionDeps["onChallenge"];
    savedClick?: SessionDeps["savedClick"];
    markUsed?: SessionDeps["markUsed"];
    /** The row's live browser: a stalled call pauses in it, so the owner's click reaches the same page. */
    session?: SessionDeps["session"];
    /** Tests inject a fake cfsolve run, or false to skip the Rust solver. */
    cfsolve?: CfsolveRun | false;
    /** Tests inject the plain request cfsolve uses to find the challenge and refetch with the clearance. */
    http?: (url: string, cookies: string, userAgent: string) => Promise<JsonResponse>;
  } = {},
): Promise<PageJson> {
  // A challenge page that will not clear must fail fast: the whole run waits on this call.
  const budgetMs = deps.timeoutMs ?? sourceCaptureBudgetMs();
  const timeoutMs = budgetMs;
  const capture = captureFor(deps);
  const origin = new URL(url).origin;
  rememberSourceKey(url);
  const store = deps.store ?? defaultStore();
  const cacheKey = keys.link(url);
  const mark = deps.markUsed ?? markCalibrationUsed;
  // Did the saved source click really run, and did the page then clear? The row says which, in plain words.
  let savedRan = false;
  let savedCleared = false;
  // Why cfsolve did not answer, kept so the row and the log still name the solver that ran before the browser fallback.
  let cfsolveNote = "";

  // A cleared answer kept a short while ago: no browser, no challenge. Only a JSON body is ever stored here.
  const kept = deps.cache === false ? null : await getEntry<CachedSourceAnswer>(cacheKey, store);
  if (kept) {
    console.log(`[webdl] source link cache hit: no browser started`);
    return {
      status: kept.value.status,
      body: kept.value.body,
      challengeClicked: false,
      strategy: kept.value.strategy,
      clearance: false,
    };
  }

  const preset = await readClearance(deps);
  // The owner's saved click is looked up before the clock starts: finding it costs a database read, not browser time.
  const saved = await (deps.savedClick ?? savedClickFor)(url);
  const started = Date.now();
  const left = () => Math.max(1_000, budgetMs - (Date.now() - started));
  const calibration = saved ? { x: saved.x, y: saved.y, purpose: "challenge" as const } : null;
  // The cleared session this host already gave us: reuse it, so the second API call starts past the challenge.
  const known = sessions.get(origin);

  const run = (pair: Clearance | null, session?: { cookies?: string; userAgent?: string }) =>
    capture({
      url,
      origin,
      // The navigate path opens the endpoint, passes its challenge, reads JSON from the document and falls back to an
      // in-page fetch from the page it opened. One strategy covers both; asking for `same-context` as well would run
      // the challenge twice in the same browser.
      strategies: ["navigate"],
      timeoutMs: left(),
      challengeClickMs: sourceChallengeBudgetMs(),
      onChallenge: deps.onChallenge,
      cookies: session?.cookies ?? known?.cookies ?? pair?.cookie,
      userAgent: session?.userAgent ?? known?.userAgent ?? pair?.userAgent,
      handoffMs: deps.handoffMs ?? 0,
      onHandoff: deps.onHandoff,
      calibration: calibration ?? undefined,
      frames: !!deps.frames,
      onFrame: deps.frames?.onFrame,
      onFrameError: deps.frames?.onFrameError,
    });

  const read = (cap: CaptureResult, used: boolean): PageJson | null => {
    const text = (cap.bodyText ?? "").trim();
    // Navigating straight to the endpoint puts the JSON in the document itself.
    if ((text.startsWith("{") || text.startsWith("[")) && !isChallengeBody(text, 200)) {
      return {
        status: 200,
        body: text,
        cookies: cap.cookies,
        userAgent: cap.userAgent,
        challengeClicked: cap.challengeClicked,
        challenge: cap.challengeInfo,
        nopecha: cap.nopecha,
        strategy: "page",
        clearance: used,
        calibrationUsed: !!cap.calibrationUsed,
        calibrationCleared: cap.calibrationCleared,
      };
    }
    // Otherwise the in-page fetch (same context, credentials included) is the answer — and only a real JSON body is an
    // answer. An empty or HTML body after a cleared challenge is a page with nothing on it, not a solved call.
    const hit = cap.json[0];
    if (hit && hit.status >= 200 && hit.status < 300 && !isChallengeBody(hit.body, hit.status) && /^[[{]/.test(hit.body.trim())) {
      return {
        status: hit.status,
        body: hit.body,
        cookies: cap.cookies,
        userAgent: cap.userAgent,
        challengeClicked: cap.challengeClicked,
        challenge: cap.challengeInfo,
        nopecha: cap.nopecha,
        strategy: "page-fetch",
        clearance: used,
        calibrationUsed: !!cap.calibrationUsed,
        calibrationCleared: cap.calibrationCleared,
      };
    }
    return null;
  };

  /** A real answer: keep the host's cleared cookies, count the saved click, and store the JSON for the TTL. */
  const accept = async (answer: PageJson, cap?: CaptureResult): Promise<PageJson> => {
    if (cap) remember(origin, cap);
    else rememberPair(origin, answer.cookies ?? "", answer.userAgent ?? "");
    if (cap?.calibrationUsed && saved) {
      savedRan = true;
      savedCleared = cap.calibrationCleared !== false;
      await mark(saved.id).catch(() => {});
    }
    // cfsolve ran and did not answer: the row still names the solver and why it fell back, with or without a
    // browser challenge summary, and the challenge summary carries it too when there is one.
    const final: PageJson = cfsolveNote
      ? {
          ...answer,
          solver: cfsolveNote,
          challenge: answer.challenge
            ? {
                ...answer.challenge,
                summary: [cfsolveNote, answer.challenge.summary].filter((line): line is string => !!line).join(" · "),
              }
            : answer.challenge,
        }
      : answer;
    if (deps.cache !== false && !isChallengeBody(final.body, final.status)) {
      await putEntry<CachedSourceAnswer>(
        cacheKey,
        { status: final.status, body: final.body, strategy: final.strategy ?? "page", at: Date.now() },
        ttlFor("link"),
        store,
      );
    }
    return final;
  };

  const caps: CaptureResult[] = [];
  // Keep any cookies the browser got even when the endpoint gave no JSON: the next call for this origin starts
  // with them, so a managed challenge's own cookies are reused too, not only a finished clearance.
  const rememberCookies = (c: CaptureResult) => {
    if ((c.cookies ?? "").trim()) remember(origin, c);
  };

  // The Rust Cloudflare solver (cfsolve) runs first when it is installed: a direct request finds out whether the
  // endpoint answers JSON or a challenge, cfsolve clears the challenge page and prints cf_clearance (or a token for
  // a widget page), and the real URL is fetched again with that cookie/token and the profile's matching UA and IP.
  // Any failure here falls through to the browser + EzSolver path unchanged; cfsolveNote makes the row say so.
  const cfsolveSolver: CfsolveRun | undefined =
    deps.cfsolve === false ? undefined : (deps.cfsolve ?? (cfsolveAvailable() ? runCfsolve : undefined));
  if (cfsolveSolver) {
    const proxy = proxyForSource(url);
    const solverLog = (detail: string) => console.log(`[webdl] source: solver: cfsolve: ${detail}`);
    const seedCookie = known?.cookies || preset?.cookie || "";
    const seedUa = known?.userAgent || preset?.userAgent || cfsolveProfileUserAgent();
    const cfsolveHttp: (u: string, c: string, ua: string) => Promise<JsonResponse> =
      deps.http ??
      (async (u, c, ua) => {
        const timeout = Math.min(20_000, Math.max(2_000, left()));
        return proxy
          ? fetchWithCurlClearance(u, c, ua, proxy, { timeoutMs: timeout })
          : fetchWithClearance(u, c, ua, { timeoutMs: timeout });
      });
    const isJsonAnswer = (hit: JsonResponse): boolean =>
      hit.status >= 200 && hit.status < 300 && !isChallengeBody(hit.body, hit.status) && /^[[{]/.test(hit.body.trim());
    const via = proxy ? " through the configured proxy" : "";
    try {
      solverLog(`trying ${maskSourceUrl(url)}${via}`);
      const first = await cfsolveHttp(url, seedCookie, seedUa);
      if (isJsonAnswer(first)) {
        const reused = !!known?.cookies;
        const presetOnly = !reused && !!preset?.cookie;
        solverLog(reused ? "clearance reused (the source answered JSON)" : "no challenge needed (the source answered JSON)");
        const answer: PageJson = {
          status: first.status,
          body: first.body,
          cookies: seedCookie,
          userAgent: seedUa,
          strategy: reused ? "cfsolve-clearance" : presetOnly ? "clearance-http" : "cfsolve-direct",
          clearance: presetOnly,
          solver: reused ? "cfsolve: clearance reused" : "cfsolve: no challenge needed",
          challenge: reused
            ? { state: "solved", how: "cfsolve", seconds: 0, summary: "cfsolve: clearance reused" }
            : { state: "none", how: "none", seconds: 0, summary: "no challenge (JSON directly)" },
        };
        return await accept(answer);
      }
      solverLog(`challenge page at ${maskSourceUrl(url)}${via}; starting cfsolve`);
      const timeout = Math.max(2_000, Math.min(cfsolveTimeoutMs(), left() - 5_000));
      const solved = await cfsolveSolver(url, { proxy, timeoutMs: timeout });
      if (solved.ok && solved.kind === "clearance" && solved.cookie) {
        const ua = solved.userAgent || seedUa;
        const clearedHtml = (solved.html ?? "").trim();
        if (clearedHtml && isJsonAnswer({ status: 200, body: clearedHtml })) {
          // cfsolve's own clear already fetched the protected page: use its JSON body and skip a second request
          // that Cloudflare can challenge again when the TLS fingerprint differs from the Safari profile.
          solverLog("clearance ok");
          const answer: PageJson = {
            status: 200,
            body: clearedHtml,
            cookies: solved.cookie,
            userAgent: ua,
            strategy: "cfsolve",
            solver: "cfsolve: clearance ok",
            challenge: { state: "solved", how: "cfsolve", seconds: solved.seconds, summary: "cfsolve: clearance ok" },
          };
          return await accept(answer);
        }
        const second = await cfsolveHttp(url, solved.cookie, ua);
        if (isJsonAnswer(second)) {
          solverLog("clearance ok");
          const answer: PageJson = {
            status: second.status,
            body: second.body,
            cookies: solved.cookie,
            userAgent: ua,
            strategy: "cfsolve",
            solver: "cfsolve: clearance ok",
            challenge: { state: "solved", how: "cfsolve", seconds: solved.seconds, summary: "cfsolve: clearance ok" },
          };
          return await accept(answer);
        }
        const why = `clearance returned HTTP ${second.status}${isChallengeBody(second.body, second.status) ? " challenge" : " non-JSON"}`;
        cfsolveNote = `cfsolve: failed (${why})`;
        solverLog(`failed (${why})`);
      } else if (solved.ok && solved.kind === "token" && solved.token) {
        const ua = solved.userAgent || seedUa;
        const tokenUrl = `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(solved.token)}`;
        const second = await cfsolveHttp(tokenUrl, "", ua);
        if (isJsonAnswer(second)) {
          solverLog("token ok");
          const answer: PageJson = {
            status: second.status,
            body: second.body,
            cookies: "",
            userAgent: ua,
            strategy: "cfsolve-token",
            solver: "cfsolve: token ok",
            challenge: { state: "solved", how: "cfsolve", seconds: solved.seconds, summary: "cfsolve: token ok" },
          };
          return await accept(answer);
        }
        const why = `token returned, endpoint answered HTTP ${second.status}${isChallengeBody(second.body, second.status) ? " challenge" : " non-JSON"}`;
        cfsolveNote = `cfsolve: failed (${why})`;
        solverLog(`failed (${why})`);
      } else if (solved.kind === "skipped") {
        const detail = solved.detail || "skipped (unknown reason)";
        cfsolveNote = `cfsolve: ${detail.startsWith("skipped") ? detail : `skipped (${detail})`}`;
        solverLog(`${detail}; using the browser + EzSolver path`);
      } else {
        const detail = solved.ok
          ? "failed (cfsolve returned no usable clearance or token)"
          : solved.detail || "failed (no clearance or token)";
        cfsolveNote = `cfsolve: ${detail.startsWith("failed") ? detail : `failed (${detail})`}`;
        solverLog(cfsolveNote.slice("cfsolve: ".length));
      }
    } catch (error) {
      const why = sanitizeCfsolveText(error instanceof Error ? error.message : String(error)) || "unknown error";
      cfsolveNote = `cfsolve: failed (${why})`;
      solverLog(`failed (${why})`);
    }
  }

  let cap = await run(preset);
  logSolver(cap);
  rememberCookies(cap);
  caps.push(cap);
  let used = !!preset;
  let answer = read(cap, used);
  if (answer) return await accept(answer, cap);

  // The pair was sent and Cloudflare refused it: delete it, log one line, and run the normal path without it.
  if (preset && budgetMs - (Date.now() - started) > 3_000) {
    const status = cap.json[0]?.status ?? 0;
    if (status === 401 || status === 403) {
      await dropClearance(deps, status, url);
      used = false;
      cap = await run(null);
      logSolver(cap);
      rememberCookies(cap);
      caps.push(cap);
      answer = read(cap, used);
      if (answer) return await accept(answer, cap);
    }
  }

  // The page is still a challenge. That browser exported a session for this host: ask once more with it, and only it.
  const sessionCookies = cap.cookies.trim();
  if (sessionCookies && budgetMs - (Date.now() - started) > 3_000) {
    cap = await run(null, { cookies: sessionCookies, userAgent: cap.userAgent });
    logSolver(cap);
    rememberCookies(cap);
    caps.push(cap);
    answer = read(cap, used);
    if (answer) return await accept(answer, cap);
  }

  // The page's own kind decides the words: a spinner-only interstitial is never described as a checkbox that was clicked.
  const info = cap.challengeInfo;
  const kindNote = info?.note || challengeKindNote(info?.kind);
  const click = cap.challengeClicked
    ? "a tick box was clicked and the page did not move on"
    : "no tick box was on the page";
  // How many clicks and rounds the humanizer really spent, so a failed row can be compared with the next try.
  // The sidecar's own sentence about its clicks: a row that never clicked says why here, so the container log is never
  // needed to explain it.
  const tried = [info?.summary, aimSentence(info?.aim)]
    .filter((line): line is string => !!line)
    .map((line) => ` · ${line}`)
    .join("");
  const withPair = preset ? " (the saved clearance was used)" : "";
  // A page that only shows a spinner cannot be clicked by anyone: the likely reason is the container's address, and the
  // owner can act on that with his own proxy. Said as a hint, never as a cause we did not see.
  const stuckOnSpinner = info?.kind === "self" || (!info?.kind && !cap.challengeClicked);
  const nopecha = nopechaLine(cap.nopecha);
  const hint =
    [cap.nopecha && !cap.nopecha.loaded ? nopecha : null, stuckOnSpinner ? CHALLENGE_IP_HINT : null]
      .filter((line): line is string => !!line)
      .join(" · ") || undefined;
  // The measured time when the browser reported one, the budget otherwise. The sentence starts with the phrase the page
  // and the rows show, so a blocked source is never a mystery and never a two-minute wait. It ends with the facts the
  // owner needs to report the failure: the endpoint (key masked), the status, the content type and the first 200 chars.
  const took = cap.challengeInfo?.seconds;
  const seconds = (took && took > 0 ? took : Math.round(budgetMs / 1000)).toFixed(1);
  const hit = cap.json[0];
  // A saved source click that ran and still left the challenge up: name the setting that gives the next try more time.
  if (saved && cap.calibrationUsed && !savedCleared) savedRan = true;
  const savedLine = savedRan ? ` · ${SOURCE_CLICK_STILL_UP}` : "";
  const facts = hit
    ? { status: hit.status, contentType: hit.contentType ?? undefined, body: hit.body }
    : { status: cap.bodyText ? 200 : 0, contentType: "text/html", body: cap.bodyText ?? "" };
  // A failed in-page request (status 0, no content type) is neither an HTTP reply nor a blank page: name the URL and
  // the browser's own cause in plain words.
  const cleared = clearedIn(caps);
  const fetchCause = fetchFailureCause(facts);
  // cfsolve's result goes first, so a row cut at 300 characters still names the solver and its result.
  const solverLead = cfsolveNote ? `${cfsolveNote} — ` : "";
  const withSolver = (error: WebdlError): WebdlError => {
    if (cfsolveNote) (error as WebdlError & { solver?: string }).solver = cfsolveNote;
    return error;
  };
  if (fetchCause) {
    const sentence =
      (cfsolveNote ? `${cfsolveNote} · ` : "") +
      `${fetchFailureText(url, fetchCause)}${cleared ? ` · the challenge passed (${cleared.how} in ${cleared.seconds} s), then the request failed` : ""}${savedLine}`;
    console.log(`[webdl] source: ${sentence}`);
    throw withSolver(new WebdlError(sentence, 502, "source-fetch-failed"));
  }
  // The challenge really cleared and the endpoint still had nothing to give. That is a cleared page with no answer, not a
  // solver failure: the row says so, and names what the page really was (status, content type, first bytes).
  if (cleared) {
    console.log(
      `[webdl] source: cleared, page empty at ${maskSourceUrl(url)}: the challenge passed (${cleared.how} in ${cleared.seconds} s) and the page carried no answer`,
    );
    throw withSolver(clearedEmptyError(url, facts, cleared, cfsolveNote));
  }
  const sentence =
    `challenge: unsolved after ${seconds} s — ` +
    solverLead +
    sourceFailureText({ kind: "challenge", url, ...facts, cause: `${kindNote ?? click}${tried}${withPair}`, hint }) +
    savedLine;
  console.log(`[webdl] source: ${sentence}`);
  throw withSolver(new WebdlError(sentence, 502, "source-challenge"));
}

export async function fetchSourceJson(url: string, deps: Partial<SessionDeps> = {}): Promise<SourceJson> {
  const d: SessionDeps = { http: fetchWithClearance, persist: persistSourceFailure, ...deps, capture: captureFor(deps) };
  const origin = new URL(url).origin;
  const known = sessions.get(origin);
  const preset = await readClearance(deps);
  // The whole call shares one challenge budget: a blocked source must answer in the budget, not once per strategy.
  const budget = deps.timeoutMs ?? sourceCaptureBudgetMs();
  const startedAt = Date.now();
  const left = () => Math.max(1_000, budget - (Date.now() - startedAt));
  const tookSeconds = () => ((Date.now() - startedAt) / 1000).toFixed(1);
  const seedCookie = known?.cookies || preset?.cookie || "";
  const seedUa = known?.userAgent || preset?.userAgent || "";
  const usedPreset = !known?.cookies && !!preset;
  const log: string[] = [];
  if (preset) log.push(`saved clearance: ${preset.source === "env" ? "WEB_DL_CLEARANCE" : "Settings"}`);

  // The owner's saved click for this host: the same shortcut the host pages use. The sidecar applies it first.
  const saved = await (deps.savedClick ?? savedClickFor)(url);
  const calibration = saved ? { x: saved.x, y: saved.y, purpose: "challenge" as const } : undefined;
  const mark = deps.markUsed ?? markCalibrationUsed;
  const keepCleared = async (cap: CaptureResult): Promise<void> => {
    if (cap.calibrationUsed && saved) await mark(saved.id).catch(() => {});
  };

  // A previous call on this origin proved that the plain request works: do not start a browser again. (Not when a proxy
  // is set: that cached answer came from a direct request this deployment may not allow.)
  if (known?.plainHttp && seedCookie && !proxyForSource(url)) {
    log.push("cached clearance: plain HTTP request, no browser");
    const hit = await d.http(url, seedCookie, seedUa);
    if (!challenged(hit)) return { ...hit, strategy: "cached-clearance", clearance: usedPreset };
    known.plainHttp = false;
    log.push(`cached clearance rejected: ${describe(hit)}`);
    if (hit.status === 401 || hit.status === 403) await dropClearance(d, hit.status, url);
  }

  // 1. the browser context that just passed the challenge (seeded with the saved pair when there is one)
  const sink = { frames: !!deps.frames, onFrame: deps.frames?.onFrame, onFrameError: deps.frames?.onFrameError };
  const shared = {
    handoffMs: deps.handoffMs ?? 0,
    onHandoff: deps.onHandoff,
    calibration,
    // The lookup is a source page too: its saved click waits for the automatic attempt, exactly like the link call.
    calibrationAfter: true,
    challengeClickMs: sourceChallengeBudgetMs(),
    onChallenge: deps.onChallenge,
  };
  /** The row line when a saved source click ran in any of these captures and the challenge was still up. */
  const savedLine = (...caps: Array<CaptureResult | null>): string =>
    caps.some((cap) => cap?.calibrationUsed) ? ` · ${SOURCE_CLICK_STILL_UP}` : "";
  const one = await d.capture({ url, origin, strategies: ["same-context"], cookies: seedCookie, userAgent: seedUa, timeoutMs: left(), ...sink, ...shared });
  logSolver(one);
  log.push(...one.log.slice(-6));
  remember(origin, one);
  await keepCleared(one);
  const hit1 = one.json[0];
  const reason1 = describe(hit1);
  if (!challenged(hit1)) {
    log.push(`strategy 1 (same context): ${reason1}`);
    return { ...hit1!, strategy: "same-context", clearance: usedPreset };
  }
  log.push(`strategy 1 (same context) failed: ${reason1}`);
  if (usedPreset && (hit1?.status === 401 || hit1?.status === 403)) await dropClearance(d, hit1.status, url);

  // 2. the clearance as a plain HTTP request — only when the request may go out the way the browser does. A Node request
  // cannot use WEB_DL_PROXY, so a deployment that needs a proxy must never send this one direct.
  const session = sessions.get(origin)!;
  const proxy = proxyForSource(url);
  let reason2 = "skipped (the browser exported no cookies)";
  if (proxy) {
    reason2 = "skipped (a proxy is set for the source and a plain request would bypass it)";
    log.push(`strategy 2: ${reason2}`);
    console.log(`[webdl] source ${origin}: strategy 2 (plain HTTP) ${reason2}`);
  } else if (session.cookies) {
    let hit2: JsonResponse | null = null;
    try {
      hit2 = await d.http(url, session.cookies, session.userAgent);
      reason2 = describe(hit2);
    } catch (e) {
      // The sentence names the URL, the cause and the wait. A raw TypeError is classified here, never printed as
      // "fetch failed".
      reason2 = isWebdlError(e)
        ? e.message
        : describeRequestFailure({ what: "The plain source request", url, error: e });
      log.push(`strategy 2 (clearance + plain HTTP) could not run: ${reason2}`);
    }
    if (hit2 && !challenged(hit2)) {
      session.plainHttp = true;
      log.push(`strategy 2 (clearance + plain HTTP): ${reason2}`);
      return { ...hit2, strategy: "clearance-http", clearance: usedPreset };
    }
    if (hit2) {
      log.push(`strategy 2 (clearance + plain HTTP) failed: ${reason2}`);
      if (usedPreset && (hit2.status === 401 || hit2.status === 403)) await dropClearance(d, hit2.status, url);
    }
  } else {
    log.push(`strategy 2: ${reason2}`);
  }

  // 3. navigate the tab to the URL — only while budget is left: a blocked source must not hold the run twice.
  let three: CaptureResult | null = null;
  if (budget - (Date.now() - startedAt) >= 2_000) {
    three = await d.capture({ url, origin, strategies: ["navigate"], cookies: session.cookies, timeoutMs: left(), ...sink, ...shared });
    if (three) logSolver(three);
  } else {
    log.push("strategy 3 (navigate) skipped: the challenge budget ran out");
  }
  if (!three) {
    const dir = await d.persist({ url, status: hit1?.status ?? 0, body: hit1?.body ?? "", log: log.filter((line) => !!line) });
    // The challenge cleared and the call still answered nothing: a cleared, empty page, never a solver failure.
    const cleared = clearedIn([one]);
    if (cleared) {
      console.log(`[webdl] source: cleared, page empty at ${maskSourceUrl(url)}: the challenge passed and the call had no answer`);
      throw clearedEmptyError(
        url,
        { status: hit1?.status ?? (one.bodyText ? 200 : 0), contentType: hit1?.contentType ?? "text/html", body: hit1?.body ?? one.bodyText ?? "" },
        cleared,
      );
    }
    const firstCause = hit1 ? fetchFailureCause({ status: hit1.status, contentType: hit1.contentType ?? undefined, body: hit1.body }) : null;
    if (firstCause) {
      const sentence = fetchFailureText(url, firstCause);
      console.log(`[webdl] source: ${sentence}`);
      throw new WebdlError(sentence, 502, "source-fetch-failed");
    }
    throw new WebdlError(
      `challenge: unsolved after ${tookSeconds()} s: the source blocked the request on ${maskSourceUrl(url)}: every strategy got a Cloudflare challenge instead of JSON ` +
        `(strategy 1: ${reason1}; strategy 2: ${reason2}; strategy 3: skipped, the challenge budget ran out). ` +
        `The last answer and the log are in ${dir}/l-failure.html.${savedLine(one)}`,
      502,
      "source-challenge",
    );
  }
  log.push(...three.log.slice(-6));
  remember(origin, three);
  await keepCleared(three);
  const hit3 = three.json[0];
  const reason3 = describe(hit3);
  if (!challenged(hit3)) {
    log.push(`strategy 3 (navigate): ${reason3}`);
    return { ...hit3!, strategy: "navigate", clearance: usedPreset };
  }
  log.push(`strategy 3 (navigate) failed: ${reason3}`);

  // 4. keep the evidence, say one thing
  const last = hit3 ?? hit1;
  const dir = await d.persist({
    url,
    status: last?.status ?? 0,
    body: last?.body ?? "",
    log: log.filter((line) => !!line),
  });
  // The challenge cleared and the call still answered nothing: a cleared, empty page, never a solver failure.
  const cleared = clearedIn([one, three]);
  if (cleared) {
    console.log(`[webdl] source: cleared, page empty at ${maskSourceUrl(url)}: the challenge passed and the call had no answer`);
    throw clearedEmptyError(
      url,
      { status: last?.status ?? (three.bodyText ? 200 : 0), contentType: last?.contentType ?? "text/html", body: last?.body ?? three.bodyText ?? "" },
      cleared,
    );
  }
  const lastCause = last ? fetchFailureCause({ status: last.status, contentType: last.contentType ?? undefined, body: last.body }) : null;
  if (lastCause) {
    const sentence = fetchFailureText(url, lastCause);
    console.log(`[webdl] source: ${sentence}`);
    throw new WebdlError(sentence, 502, "source-fetch-failed");
  }
  const reason = [`strategy 1: ${reason1}`, `strategy 2: ${reason2}`, `strategy 3: ${reason3}`].join("; ");
  throw new WebdlError(
    `challenge: unsolved after ${tookSeconds()} s: the source blocked the request on ${maskSourceUrl(url)}: every strategy got a Cloudflare challenge instead of JSON (${reason}). ` +
      `The last answer and the log are in ${dir}/l-failure.html.${savedLine(one, three)}`,
    502,
    "source-challenge",
  );
}
