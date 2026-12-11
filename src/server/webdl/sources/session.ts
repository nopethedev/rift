/**
 * Ordered strategies for one source API request, and the per-process session that makes the second call cheap.
 *
 *   1. same-context      the browser that passed the challenge stays open; load the origin root, then fetch the URL in
 *                        that page with `credentials: "include"`, a referrer and `mode: "same-origin"`.
 *   2. clearance-http    export the cookies (cf_clearance, __cf_bm, …) and the browser user agent, then ask from Node as
 *                        a plain request with a full browser header set. Cheapest, and the one that usually works.
 *   3. navigate          load the URL in the tab itself and read the rendered JSON, with the challenge retry.
 *   4. persist           nothing worked: save the last body and headers to perf/webdl-<timestamp>/ and throw one clear error.
 *
 * The first JSON answer wins. A challenge page is never parsed and never turned into an empty server list.
 */
import { capturePage, type CaptureResult } from "../engine";
import { WebdlError } from "../types";
import { fetchWithClearance, persistSourceFailure } from "./http";
import { isChallengeBody, type JsonResponse, type PageJson } from "./types";

export type StrategyName = "same-context" | "clearance-http" | "navigate" | "cached-clearance";

export interface SourceJson extends JsonResponse {
  strategy: StrategyName;
}

export interface SessionDeps {
  capture: (opts: { url: string; origin: string; strategies: string[]; cookies?: string; timeoutMs?: number }) => Promise<CaptureResult>;
  http: (url: string, cookies: string, ua: string) => Promise<JsonResponse>;
  persist: (info: { url: string; status: number; body: string; log: string[] }) => Promise<string>;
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

const defaultCapture: SessionDeps["capture"] = (opts) =>
  capturePage({
    pageUrl: `${opts.origin}/`,
    host: "source",
    json: [opts.url],
    strategies: opts.strategies,
    cookies: opts.cookies,
    timeoutMs: opts.timeoutMs ?? 45_000,
    attempts: 2,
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

/**
 * A source API call that must happen inside a real page: open the URL itself (that is where Cloudflare asks for the
 * checkbox), clear the challenge, then read the answer from the document or ask for it again inside the page.
 * Cookies and UA come back so the caller can reuse them.
 */
export async function fetchJsonFromPage(
  url: string,
  deps: { capture?: SessionDeps["capture"]; timeoutMs?: number } = {},
): Promise<PageJson> {
  const timeoutMs = deps.timeoutMs ?? (Number(process.env.WEB_DL_TIMEOUT_MS) || 90_000);
  const capture = deps.capture ?? defaultCapture;
  const origin = new URL(url).origin;
  const cap = await capture({ url, origin, strategies: ["same-context", "navigate"], timeoutMs });
  const text = (cap.bodyText ?? "").trim();
  // Navigating straight to the endpoint puts the JSON in the document itself.
  if ((text.startsWith("{") || text.startsWith("[")) && !isChallengeBody(text, 200)) {
    return { status: 200, body: text, cookies: cap.cookies, userAgent: cap.userAgent, challengeClicked: cap.challengeClicked, strategy: "page" };
  }
  // Otherwise the in-page fetch (same context, credentials included) is the answer.
  const hit = cap.json[0];
  if (hit && hit.status >= 200 && hit.status < 300 && !isChallengeBody(hit.body, hit.status)) {
    return { status: hit.status, body: hit.body, cookies: cap.cookies, userAgent: cap.userAgent, challengeClicked: cap.challengeClicked, strategy: "page-fetch" };
  }
  const click = cap.challengeClicked ? "the checkbox was clicked once and the page did not move on" : "no checkbox could be clicked";
  throw new WebdlError(
    `The source's link page stayed behind a Cloudflare challenge for ${Math.round(timeoutMs / 1000)} s (${click}).`,
    502,
    "source-challenge",
  );
}

export async function fetchSourceJson(url: string, deps: Partial<SessionDeps> = {}): Promise<SourceJson> {
  const d: SessionDeps = { capture: defaultCapture, http: fetchWithClearance, persist: persistSourceFailure, ...deps };
  const origin = new URL(url).origin;
  const known = sessions.get(origin);
  const log: string[] = [];

  // A previous call on this origin proved that the plain request works: do not start a browser again.
  if (known?.plainHttp && known.cookies) {
    log.push("cached clearance: plain HTTP request, no browser");
    const hit = await d.http(url, known.cookies, known.userAgent);
    if (!challenged(hit)) return { ...hit, strategy: "cached-clearance" };
    known.plainHttp = false;
    log.push(`cached clearance rejected: ${describe(hit)}`);
  }

  // 1. the browser context that just passed the challenge
  const one = await d.capture({ url, origin, strategies: ["same-context"], cookies: known?.cookies, timeoutMs: 45_000 });
  log.push(...one.log.slice(-6));
  remember(origin, one);
  const hit1 = one.json[0];
  const reason1 = describe(hit1);
  if (!challenged(hit1)) {
    log.push(`strategy 1 (same context): ${reason1}`);
    return { ...hit1!, strategy: "same-context" };
  }
  log.push(`strategy 1 (same context) failed: ${reason1}`);

  // 2. the clearance as a plain HTTP request
  const session = sessions.get(origin)!;
  let reason2 = "skipped (the browser exported no cookies)";
  if (session.cookies) {
    const hit2 = await d.http(url, session.cookies, session.userAgent);
    reason2 = describe(hit2);
    if (!challenged(hit2)) {
      session.plainHttp = true;
      log.push(`strategy 2 (clearance + plain HTTP): ${reason2}`);
      return { ...hit2, strategy: "clearance-http" };
    }
    log.push(`strategy 2 (clearance + plain HTTP) failed: ${reason2}`);
  } else {
    log.push(`strategy 2: ${reason2}`);
  }

  // 3. navigate the tab to the URL
  const three = await d.capture({ url, origin, strategies: ["navigate"], cookies: session.cookies, timeoutMs: 45_000 });
  log.push(...three.log.slice(-6));
  remember(origin, three);
  const hit3 = three.json[0];
  const reason3 = describe(hit3);
  if (!challenged(hit3)) {
    log.push(`strategy 3 (navigate): ${reason3}`);
    return { ...hit3!, strategy: "navigate" };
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
    `The source blocked the request: every strategy got a Cloudflare challenge instead of JSON (${reason}). ` +
      `The last answer and the log are in ${dir}/l-failure.html.`,
    502,
    "source-challenge",
  );
}
