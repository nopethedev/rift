/**
 * Ordered strategies for one source API request, and the per-process session that makes the second call cheap.
 *
 *   0. saved clearance  the `cf_clearance` pair the admin pasted in Settings (or WEB_DL_CLEARANCE) is restored in the
 *                       browser context, with the user agent it was solved with. That is the cheapest way past
 *                       "Just a moment..." and it needs no proxy. A 401/403 answer deletes the pair and falls through.
 *   1. same-context     the browser that passed the challenge stays open; load the origin root, then fetch the URL in
 *                       that page with `credentials: "include"`, a referrer and `mode: "same-origin"`.
 *   2. clearance-http   export the cookies (cf_clearance, __cf_bm, …) and the browser user agent, then ask from Node as
 *                       a plain request with a full browser header set. Cheapest, and the one that usually works.
 *   3. navigate         load the URL in the tab itself and read the rendered JSON, with the challenge retry.
 *   4. persist          nothing worked: save the last body and headers to perf/webdl-<timestamp>/ and throw one clear error.
 *
 * The first JSON answer wins. A challenge page is never parsed and never turned into an empty server list.
 */
import { capturePage, type CaptureResult } from "../engine";
import { clearanceRejected, getClearance, type Clearance } from "../clearance";
import { WebdlError, isWebdlError, type FrameSink } from "../types";
import { fetchWithClearance, persistSourceFailure } from "./http";
import { describeRequestFailure, proxyForSource } from "./errors";
import { isChallengeBody, type JsonResponse, type PageJson } from "./types";

export type StrategyName = "same-context" | "clearance-http" | "navigate" | "cached-clearance";

export interface SourceJson extends JsonResponse {
  strategy: StrategyName;
  /** The saved `cf_clearance` pair was used for this answer. */
  clearance?: boolean;
}

export interface SessionDeps {
  capture: (opts: {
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
  }) => Promise<CaptureResult>;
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
}

interface Session {
  cookies: string;
  userAgent: string;
  /** Strategy 2 already worked for this origin: try it first next time, without a browser. */
  plainHttp: boolean;
  at: number;
}

const sessions = new Map<string, Session>();

/** Tests only: forget the clearance cache. */
export const forgetSourceSessions = (): void => void sessions.clear();
export const sourceSession = (origin: string): Session | undefined => sessions.get(origin);

const challenged = (hit: { status: number; body: string } | undefined): boolean =>
  !hit || isChallengeBody(hit.body, hit.status) || (hit.status === 0 && !hit.body.trim());

const describe = (hit: { status: number; body: string } | undefined): string => {
  if (!hit) return "no answer";
  const body = hit.body.trim();
  if (!body) return `HTTP ${hit.status}, empty body`;
  if (isChallengeBody(body, hit.status)) return `HTTP ${hit.status}, Cloudflare challenge page`;
  return `HTTP ${hit.status}, ${body.slice(0, 60).replace(/\s+/g, " ")}`;
};

/**
 * How long the source API may spend on one challenge before the call says `unsolved` and stops. A challenge that a
 * person can pass usually clears in a few seconds; a datacenter IP that Cloudflare will never let through must not hold
 * a run for two minutes. `WEB_DL_SOURCE_CHALLENGE_MS`, default 25 s, clamped to 5..90 s.
 */
export function sourceChallengeBudgetMs(raw: string | undefined = process.env.WEB_DL_SOURCE_CHALLENGE_MS): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 25_000;
  return Math.min(90_000, Math.max(5_000, n));
}

const defaultCapture: SessionDeps["capture"] = (opts) =>
  capturePage({
    pageUrl: `${opts.origin}/`,
    host: "source",
    json: [opts.url],
    strategies: opts.strategies,
    cookies: opts.cookies,
    userAgent: opts.userAgent,
    timeoutMs: opts.timeoutMs ?? sourceChallengeBudgetMs(),
    deadlineMs: opts.timeoutMs ?? sourceChallengeBudgetMs(),
    attempts: 2,
    frames: opts.frames,
    onFrame: opts.onFrame,
    onFrameError: opts.onFrameError,
  });

const remember = (origin: string, capture: CaptureResult): void => {
  const previous = sessions.get(origin);
  sessions.set(origin, {
    cookies: capture.cookies || previous?.cookies || "",
    userAgent: capture.userAgent || previous?.userAgent || "",
    plainHttp: previous?.plainHttp ?? false,
    at: Date.now(),
  });
};

const readClearance = (deps: { clearance?: SessionDeps["clearance"] }) => (deps.clearance ?? (() => getClearance()))();
const dropClearance = (deps: { clear?: SessionDeps["clear"] }, status: number, url: string) =>
  (deps.clear ?? ((s: number, u: string) => clearanceRejected(s, u)))(status, url);

/**
 * A source API call that must happen inside a real page: open the URL itself (that is where Cloudflare asks for the
 * checkbox), clear the challenge, then read the answer from the document or ask for it again inside the page.
 * Cookies and UA come back so the caller can reuse them. A saved clearance pair is restored first; a 401/403 answer
 * deletes it and the normal challenge path runs once more without it.
 */
export async function fetchJsonFromPage(
  url: string,
  deps: {
    capture?: SessionDeps["capture"];
    timeoutMs?: number;
    frames?: FrameSink;
    clearance?: SessionDeps["clearance"];
    clear?: SessionDeps["clear"];
  } = {},
): Promise<PageJson> {
  // A challenge page that will not clear must fail fast: the whole run waits on this call.
  const budgetMs = deps.timeoutMs ?? sourceChallengeBudgetMs();
  const timeoutMs = budgetMs;
  const capture = deps.capture ?? defaultCapture;
  const origin = new URL(url).origin;
  const preset = await readClearance(deps);
  const started = Date.now();
  const left = () => Math.max(1_000, budgetMs - (Date.now() - started));

  const run = (pair: Clearance | null) =>
    capture({
      url,
      origin,
      strategies: ["same-context", "navigate"],
      timeoutMs: left(),
      cookies: pair?.cookie,
      userAgent: pair?.userAgent,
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
        strategy: "page",
        clearance: used,
      };
    }
    // Otherwise the in-page fetch (same context, credentials included) is the answer.
    const hit = cap.json[0];
    if (hit && hit.status >= 200 && hit.status < 300 && !isChallengeBody(hit.body, hit.status)) {
      return {
        status: hit.status,
        body: hit.body,
        cookies: cap.cookies,
        userAgent: cap.userAgent,
        challengeClicked: cap.challengeClicked,
        challenge: cap.challengeInfo,
        strategy: "page-fetch",
        clearance: used,
      };
    }
    return null;
  };

  let cap = await run(preset);
  let used = !!preset;
  let answer = read(cap, used);
  if (answer) return answer;

  // The pair was sent and Cloudflare refused it: delete it, log one line, and run the normal path without it.
  if (preset && budgetMs - (Date.now() - started) > 3_000) {
    const status = cap.json[0]?.status ?? 0;
    if (status === 401 || status === 403) {
      await dropClearance(deps, status, url);
      used = false;
      cap = await run(null);
      answer = read(cap, used);
      if (answer) return answer;
    }
  }

  const click = cap.challengeClicked ? "the checkbox was clicked once and the page did not move on" : "no checkbox could be clicked";
  const withPair = preset ? " with the saved clearance" : "";
  // The measured time when the browser reported one, the budget otherwise. The sentence starts with the phrase the page
  // and the rows show, so a blocked source is never a mystery and never a two-minute wait.
  const took = cap.challengeInfo?.seconds;
  const seconds = (took && took > 0 ? took : Math.round(budgetMs / 1000)).toFixed(1);
  throw new WebdlError(
    `challenge: unsolved after ${seconds} s: the source's link page stayed behind a Cloudflare challenge (${click}${withPair}).`,
    502,
    "source-challenge",
  );
}

export async function fetchSourceJson(url: string, deps: Partial<SessionDeps> = {}): Promise<SourceJson> {
  const d: SessionDeps = { capture: defaultCapture, http: fetchWithClearance, persist: persistSourceFailure, ...deps };
  const origin = new URL(url).origin;
  const known = sessions.get(origin);
  const preset = await readClearance(deps);
  // The whole call shares one challenge budget: a blocked source must answer in the budget, not once per strategy.
  const budget = deps.timeoutMs ?? sourceChallengeBudgetMs();
  const startedAt = Date.now();
  const left = () => Math.max(1_000, budget - (Date.now() - startedAt));
  const tookSeconds = () => ((Date.now() - startedAt) / 1000).toFixed(1);
  const seedCookie = known?.cookies || preset?.cookie || "";
  const seedUa = known?.userAgent || preset?.userAgent || "";
  const usedPreset = !known?.cookies && !!preset;
  const log: string[] = [];
  if (preset) log.push(`saved clearance: ${preset.source === "env" ? "WEB_DL_CLEARANCE" : "Settings"}`);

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
  const one = await d.capture({ url, origin, strategies: ["same-context"], cookies: seedCookie, userAgent: seedUa, timeoutMs: left(), ...sink });
  log.push(...one.log.slice(-6));
  remember(origin, one);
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
    three = await d.capture({ url, origin, strategies: ["navigate"], cookies: session.cookies, timeoutMs: left(), ...sink });
  } else {
    log.push("strategy 3 (navigate) skipped: the challenge budget ran out");
  }
  if (!three) {
    const dir = await d.persist({ url, status: hit1?.status ?? 0, body: hit1?.body ?? "", log: log.filter((line) => !!line) });
    throw new WebdlError(
      `challenge: unsolved after ${tookSeconds()} s: the source blocked the request: every strategy got a Cloudflare challenge instead of JSON ` +
        `(strategy 1: ${reason1}; strategy 2: ${reason2}; strategy 3: skipped, the challenge budget ran out). ` +
        `The last answer and the log are in ${dir}/l-failure.html.`,
      502,
      "source-challenge",
    );
  }
  log.push(...three.log.slice(-6));
  remember(origin, three);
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
  const reason = [`strategy 1: ${reason1}`, `strategy 2: ${reason2}`, `strategy 3: ${reason3}`].join("; ");
  throw new WebdlError(
    `challenge: unsolved after ${tookSeconds()} s: the source blocked the request: every strategy got a Cloudflare challenge instead of JSON (${reason}). ` +
      `The last answer and the log are in ${dir}/l-failure.html.`,
    502,
    "source-challenge",
  );
}
