/**
 * The endpoint the source call asks for.
 *
 * The owner watched a live frame show `primesrc.me/` while the request was `/api/v1/l?key=…`: the browser was sent to the
 * origin root and the path and query were lost. These tests keep the exact endpoint in the browser, keep it through a
 * redirect to the root, and make every failure name the masked endpoint, the status, the content type and the body.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJsonFromPage, forgetSourceSessions, sourceCaptureOptions, type SourceCaptureOptions } from "./session";
import { primesrcProvider } from "./primesrc";
import { maskSourceUrl } from "../mask";
import { rowErrorText } from "../manager";
import type { CaptureResult } from "../engine";
import { CHALLENGE_HTML, MOVIE_LINK } from "./fixtures";

const URL_L = "https://primesrc.test/api/v1/l?key=_ot5l";

const result = (over: Partial<CaptureResult> = {}): CaptureResult => ({
  finalUrl: URL_L,
  title: "",
  html: "",
  requests: [],
  userAgent: "Mozilla/5.0 (browser)",
  cookies: "",
  challenge: "none",
  log: [],
  json: [],
  ...over,
});

/** A challenge at the site root: the endpoint answered 302, and the browser is not on the endpoint. */
const atRoot = result({
  finalUrl: "https://primesrc.test/",
  title: "Just a moment...",
  html: CHALLENGE_HTML,
  bodyText: "Verify you are human",
  challenge: "unsolved",
  challengeInfo: { state: "unsolved", how: "unsolved", seconds: 6.2 },
  cookies: "cf_clearance=stale",
  json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML, contentType: "text/html" }],
});

const answered = result({
  finalUrl: URL_L,
  challenge: "solved",
  challengeInfo: { state: "solved", how: "click", seconds: 3.4 },
  json: [{ url: URL_L, status: 200, body: MOVIE_LINK, contentType: "application/json", strategy: "navigate" }],
});

beforeEach(() => forgetSourceSessions());

describe("the endpoint a source call asks for", () => {
  it("opens the endpoint itself, path and query included, once", () => {
    // The browser page was the origin root before: this is the line that lost the path.
    const options = sourceCaptureOptions({ url: URL_L, origin: "https://primesrc.test", strategies: ["navigate", "same-context"] });
    expect(options.pageUrl).toBe(URL_L);
    expect(options.json).toEqual([URL_L]);
    // One browser per row: a kill is never followed by a second attempt that needs the same memory.
    expect(options.attempts).toBe(1);
    expect(options.strategies?.[0]).toBe("navigate");
    expect(options.pageUrl).not.toBe("https://primesrc.test/");
  });

  it("keeps the endpoint through a redirect to the root, with the challenge there", async () => {
    const calls: SourceCaptureOptions[] = [];
    let n = 0;
    const capture = async (opts: SourceCaptureOptions) => {
      calls.push(opts);
      n += 1;
      return n === 1 ? atRoot : answered;
    };
    const out = await fetchJsonFromPage(URL_L, { capture, cache: false, savedClick: async () => null });
    expect(out.body).toBe(MOVIE_LINK);
    // The capture ended on the root, and the next request is still the endpoint: never the redirected address.
    expect(atRoot.finalUrl).toBe("https://primesrc.test/");
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.url).toBe(URL_L);
  });

  it("keeps the query when the key contains characters a URL would escape", () => {
    const key = "a+b/c=d&e";
    const url = `https://primesrc.test/api/v1/l?key=${encodeURIComponent(key)}`;
    const options = sourceCaptureOptions({ url, origin: "https://primesrc.test", strategies: ["navigate"] });
    expect(options.pageUrl).toBe(url);
    expect(new URL(options.pageUrl).searchParams.get("key")).toBe(key);
  });
});

describe("what a failed source call says", () => {
  it("calls a challenge page a challenge, with the masked endpoint, status, type and body", async () => {
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => ({ ...atRoot, cookies: "" }),
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("cloudflare challenge on the source endpoint — no tick box was on the page");
    expect(error.message).toContain("https://primesrc.test/api/v1/l?key=***");
    // The key itself never reaches a row, a log or a screenshot.
    expect(error.message).not.toContain("_ot5l");
    expect(error.message).toContain("HTTP 403");
    expect(error.message).toContain("text/html");
    expect(error.message).toContain("<title>Just a moment...</title>");
    expect(error.message).not.toContain("not JSON");
  });

  it("names a spinner-only interstitial in plain words, with the proxy hint", async () => {
    const selfRoot = result({
      finalUrl: "https://primesrc.test/",
      title: "Just a moment...",
      html: CHALLENGE_HTML,
      bodyText: "Performing security verification",
      challenge: "unsolved",
      challengeInfo: {
        state: "unsolved",
        how: "unsolved",
        seconds: 90.0,
        kind: "self",
        note: "waiting for cloudflare to clear itself (no checkbox on the page)",
      },
      cookies: "",
      nopecha: { loaded: true, keySet: "yes" },
      json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML, contentType: "text/html" }],
    });
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => selfRoot,
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error;
    // The page's own words, then the facts, then the one thing the owner can change. A hint, never a claimed cause.
    expect(error.message).toContain(
      "cloudflare challenge on the source endpoint — waiting for cloudflare to clear itself (no checkbox on the page)",
    );
    expect(error.message).toContain("challenge: unsolved after 90.0 s");
    expect(error.message).toContain("https://primesrc.test/api/v1/l?key=***");
    expect(error.message).toContain(
      "hint: the container's IP address is likely flagged by cloudflare — send the browser through your own proxy with WEB_DL_PROXY, or run the downloader on your home box",
    );
    // A loaded NopeCHA is not blamed for the wait.
    expect(error.message).not.toContain("nopecha:");
    expect(error.message).not.toContain("_ot5l");
    expect(error.message).not.toContain("not JSON");
  });

  it("says when the NopeCHA addon is missing, next to the hint", async () => {
    const noAddon = result({
      finalUrl: "https://primesrc.test/",
      title: "Just a moment...",
      html: CHALLENGE_HTML,
      challenge: "unsolved",
      challengeInfo: {
        state: "unsolved",
        how: "unsolved",
        seconds: 25.0,
        kind: "widget",
        note: "a tick box is on the page",
      },
      nopecha: { loaded: false, keySet: "skipped", detail: "NOPECHA_KEY is not set" },
      json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML, contentType: "text/html" }],
    });
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => noAddon,
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("cloudflare challenge on the source endpoint — a tick box is on the page");
    expect(error.message).toContain("nopecha: not loaded (NOPECHA_KEY is not set)");
    // A tick box could be clicked by hand, so the address hint is not added here.
    expect(error.message).not.toContain("likely flagged by cloudflare");
  });

  it("ends the row error with the facts the owner can report, then Calibrations", async () => {
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => ({ ...atRoot, cookies: "" }),
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error;
    const row = rowErrorText(error.message);
    // The facts come last, and the one action a person can take comes after them.
    expect(row.indexOf("https://primesrc.test/api/v1/l?key=***")).toBeLessThan(row.indexOf("HTTP 403"));
    expect(row.indexOf("HTTP 403")).toBeLessThan(row.indexOf("text/html"));
    expect(row.indexOf("text/html")).toBeLessThan(row.indexOf("<title>Just a moment...</title>"));
    expect(row.endsWith("open Calibrations to fix this host")).toBe(true);
  });

  it("names the URL and the browser's cause when the in-page request never gets an HTTP answer", async () => {
    const noAnswer = result({
      finalUrl: "https://primesrc.test/",
      cookies: "",
      challenge: "none",
      json: [
        {
          url: URL_L,
          status: 0,
          body: "TypeError: Network error when attempting to fetch resource.",
          strategy: "same-context",
        },
      ],
    });
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => noAnswer,
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-fetch-failed");
    expect(error.message).toContain("https://primesrc.test/api/v1/l?key=***");
    expect(error.message).toContain("could not reach the source endpoint");
    expect(error.message).toContain("Network error when attempting to fetch resource.");
    expect(error.message).not.toContain("HTTP 0");
    expect(error.message).not.toContain("no content type");
    expect(error.message).not.toContain("challenge: unsolved");
  });

  it("does not call a failed in-page request an empty page after the challenge passed", async () => {
    const clearedThenFailed = result({
      finalUrl: "https://primesrc.test/",
      challenge: "solved",
      challengeInfo: { state: "solved", how: "click", seconds: 3.4 },
      cookies: "",
      json: [
        {
          url: URL_L,
          status: 0,
          body: "TypeError: Network error when attempting to fetch resource.",
          strategy: "navigate",
        },
      ],
    });
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => clearedThenFailed,
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-fetch-failed");
    expect(error.message).toContain("could not reach the source endpoint");
    expect(error.message).toContain("Network error when attempting to fetch resource.");
    expect(error.message).toContain("the challenge passed (click in 3.4 s), then the request failed");
    expect(error.message).not.toContain("cleared, page empty");
  });

  it("names the three ways a spinner wait can end, in the row's own words", async () => {
    for (const summary of [
      "still spinning when the budget ran out",
      "the challenge passed, then a second check appeared and stayed up",
      "the request was blocked by cloudflare (error 1020)",
    ]) {
      const stuck = result({
        finalUrl: URL_L,
        challenge: "unsolved",
        challengeInfo: {
          state: "unsolved",
          how: "unsolved",
          seconds: 90.0,
          kind: "self",
          note: "waiting for cloudflare to clear itself (no checkbox on the page)",
          summary,
        },
        cookies: "",
        json: [{ url: URL_L, status: 403, body: "Performing security verification", contentType: "text/html" }],
      });
      const error = (await fetchJsonFromPage(URL_L, {
        capture: async () => stuck,
        cache: false,
        savedClick: async () => null,
      }).catch((e: unknown) => e)) as Error;
      expect(error.message).toContain("challenge: unsolved after 90.0 s");
      expect(error.message).toContain(summary);
      expect(error.message).toContain("waiting for cloudflare to clear itself (no checkbox on the page)");
    }
  });

  it("says a non-JSON answer is not JSON, with the same facts", async () => {
    const error = (await primesrcProvider
      .link("abc", { page: async () => ({ status: 200, body: "maintenance window", contentType: "text/plain" }) })
      .catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("the source endpoint did not answer JSON");
    expect(error.message).toContain("https://primesrc.me/api/v1/l?key=***");
    expect(error.message).toContain("HTTP 200");
    expect(error.message).toContain("text/plain");
    expect(error.message).toContain("maintenance window");
  });

  it("names EzSolver in both the row and the [webdl] log when its token does not clear the challenge", async () => {
    const failed = result({
      finalUrl: URL_L,
      challenge: "unsolved",
      challengeInfo: {
        state: "unsolved",
        how: "unsolved",
        seconds: 53.0,
        kind: "widget",
        note: "a tick box is on the page",
        summary: "EzSolver returned a token in 23.4 s, but the challenge stayed up (1 field(s) written, 1 callback(s) fired)",
      },
      log: [
        "solver: asking EzSolver for a token (sitekey from the challenge frame URL, action managed, up to 60 s)",
        "solver: token-stayed (EzSolver returned a token in 23.4 s, but the challenge stayed up (1 field(s) written, 1 callback(s) fired))",
      ],
      cookies: "",
      json: [{ url: URL_L, status: 403, body: "Performing security verification", contentType: "text/html" }],
    });
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    });
    try {
      const error = (await fetchJsonFromPage(URL_L, {
        capture: async () => failed,
        cache: false,
        savedClick: async () => null,
      }).catch((e: unknown) => e)) as Error;
      expect(error.message).toContain("EzSolver returned a token in 23.4 s, but the challenge stayed up");
      expect(error.message).toContain("a tick box is on the page");
      expect(logs.some((line) => line.includes("[webdl] source: solver: asking EzSolver"))).toBe(true);
      expect(logs.some((line) => line.includes("[webdl] source: solver: token-stayed"))).toBe(true);
      expect(logs.some((line) => line.includes("[webdl] source: challenge: unsolved after 53.0 s"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("never shows the key, in a URL or in a body", async () => {
    expect(maskSourceUrl("https://primesrc.test/api/v1/l?key=SECRET&type=movie")).toBe(
      "https://primesrc.test/api/v1/l?key=***&type=movie",
    );
    // The masked copy is what a row or a frame would carry.
    const error = (await primesrcProvider
      .link("abc", { page: async () => ({ status: 403, body: CHALLENGE_HTML, contentType: "text/html" }) })
      .catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("key=***");
  });
});
