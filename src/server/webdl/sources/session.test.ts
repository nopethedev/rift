import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetSourceSessions, fetchSourceJson, type SessionDeps } from "./session";
import type { CaptureResult } from "../engine";
import { CHALLENGE_HTML, MOVIE_LINK } from "./fixtures";

const URL_L = "https://primesrc.test/api/v1/l?key=_ot5l";

function captureOfResult(over: Partial<CaptureResult> = {}): CaptureResult {
  return capture(over);
}

function capture(over: Partial<CaptureResult> = {}): CaptureResult {
  return {
    finalUrl: "https://primesrc.test/",
    title: "",
    html: "",
    requests: [],
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/158.0",
    cookies: "cf_clearance=abc123; __cf_bm=def",
    challenge: "none",
    log: ["loaded"],
    json: [],
    ...over,
  };
}

const challenge = { status: 403, body: CHALLENGE_HTML, contentType: "text/html" };
const json = { status: 200, body: MOVIE_LINK, contentType: "application/json" };

function deps(overrides: Partial<SessionDeps> = {}) {
  const persist = vi.fn(async (_info: { url: string; status: number; body: string; log: string[] }) => "/tmp/perf/webdl-test");
  const d: SessionDeps = {
    capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...json, strategy: "same-context" }] })),
    http: vi.fn(async () => json),
    persist,
    ...overrides,
  };
  return { d, persist };
}

describe("source session strategies", () => {
  beforeEach(() => forgetSourceSessions());
  afterEach(() => vi.unstubAllEnvs());

  it("strategy 1: uses the cleared context and never starts a plain request", async () => {
    const { d } = deps();
    const res = await fetchSourceJson(URL_L, d);
    expect(res.strategy).toBe("same-context");
    expect(d.http).not.toHaveBeenCalled();
    expect(d.capture).toHaveBeenCalledWith(expect.objectContaining({ strategies: ["same-context"], origin: "https://primesrc.test" }));
  });

  it("strategy 1 returns a challenge, strategy 2 returns JSON → success", async () => {
    const http = vi.fn(async () => json);
    const { d } = deps({ http, capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] })) });
    const res = await fetchSourceJson(URL_L, d);
    expect(res.strategy).toBe("clearance-http");
    expect(res.body).toContain("voe.sx");
    // The plain request carries the exact cookies and user agent the browser exported.
    expect(http).toHaveBeenCalledWith(URL_L, "cf_clearance=abc123; __cf_bm=def", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/158.0");
    expect(d.capture).toHaveBeenCalledTimes(1);
  });

  it("strategy 3: navigates when both the context and the plain request are challenged", async () => {
    const captureMock = vi
      .fn()
      .mockResolvedValueOnce(capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] }))
      .mockResolvedValueOnce(capture({ json: [{ url: URL_L, ...json, strategy: "navigate" }] }));
    const { d } = deps({ capture: captureMock, http: vi.fn(async () => challenge) });
    const res = await fetchSourceJson(URL_L, d);
    expect(res.strategy).toBe("navigate");
    expect(captureMock.mock.calls[1][0]).toMatchObject({ strategies: ["navigate"] });
  });

  it("strategy 4: saves the last answer and throws one clear error when every strategy fails", async () => {
    const { d, persist } = deps({
      capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] })),
      http: vi.fn(async () => challenge),
    });
    const error = (await fetchSourceJson(URL_L, d).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-challenge");
    expect(error.message).toMatch(/every strategy got a Cloudflare challenge/);
    expect(error.message).toMatch(/webdl-test/);
    expect(persist).toHaveBeenCalledTimes(1);
    const saved = persist.mock.calls[0][0];
    expect(saved.status).toBe(403);
    expect(saved.body).toContain("Just a moment");
  });

  it("keeps the clearance per process: the second call skips the browser", async () => {
    const { d } = deps({
      capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] })),
    });
    await fetchSourceJson(URL_L, d);
    expect(d.capture).toHaveBeenCalledTimes(1);

    const again = await fetchSourceJson("https://primesrc.test/api/v1/l?key=second", d);
    expect(again.strategy).toBe("cached-clearance");
    expect(d.capture).toHaveBeenCalledTimes(1);
    expect(d.http).toHaveBeenCalledTimes(2);
  });

  it("keeps the cause when the plain request throws, and still lets the browser finish the call", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const captureMock = vi
      .fn()
      .mockResolvedValueOnce(capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] }))
      .mockResolvedValueOnce(capture({ json: [{ url: URL_L, ...json, strategy: "navigate" }] }));
    const { d } = deps({
      capture: captureMock,
      http: vi.fn(async () => {
        throw reset;
      }),
    });
    const res = await fetchSourceJson(URL_L, d);
    expect(res.strategy).toBe("navigate");
  });

  it("names the URL and the socket cause when every strategy fails, never a bare 'fetch failed'", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const { d, persist } = deps({
      capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] })),
      http: vi.fn(async () => {
        throw reset;
      }),
    });
    const error = (await fetchSourceJson(URL_L, d).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(URL_L);
    expect(error.message).toContain("read ECONNRESET");
    expect(error.message).not.toMatch(/^fetch failed$/);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("never sends the plain request when a proxy is set for the source", async () => {
    vi.stubEnv("WEB_DL_PROXY", "http://proxy.local:8080");
    try {
      const { d } = deps({
        capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] })),
        http: vi.fn(async () => json),
      });
      const error = (await fetchSourceJson(URL_L, d).catch((e: unknown) => e)) as Error;
      // The browser path (which honours the proxy) is the only one used.
      expect(d.http).not.toHaveBeenCalled();
      expect(error.message).toMatch(/a proxy is set for the source/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stops the third strategy when the challenge budget is spent, and says how long it took", async () => {
    // The first capture uses more than the whole budget: strategy 3 must not start a second browser.
    const capture = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 60));
      return captureOfResult({ json: [{ url: URL_L, ...challenge, strategy: "same-context" }] });
    });
    const { d } = deps({ capture, http: vi.fn(async () => challenge), timeoutMs: 50 });
    await expect(fetchSourceJson(URL_L, d)).rejects.toThrow(
      /^challenge: unsolved after [\d.]+ s: the source blocked the request on https:\/\/primesrc\.test\/api\/v1\/l\?key=\*\*\*: every strategy got a Cloudflare challenge/,
    );
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("does not accept a browser request that never got an HTTP answer; the next strategy answers", async () => {
    const failed = capture({
      cookies: "",
      json: [
        {
          url: URL_L,
          status: 0,
          body: "TypeError: Network error when attempting to fetch resource.",
          strategy: "same-context",
        },
      ],
    });
    const captureMock = vi
      .fn()
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(capture({ json: [{ url: URL_L, ...json, strategy: "navigate" }] }));
    const http = vi.fn(async () => {
      throw new Error("the plain request must not run without cookies");
    });
    const { d } = deps({ capture: captureMock, http });
    const res = await fetchSourceJson(URL_L, d);
    expect(res.strategy).toBe("navigate");
    expect(res.body).toContain("voe.sx");
    expect(http).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledTimes(2);
  });

  it("names the URL and the browser's cause when the browser request never gets an HTTP answer", async () => {
    const failed = () =>
      capture({
        cookies: "",
        json: [
          {
            url: URL_L,
            status: 0,
            body: "TypeError: Network error when attempting to fetch resource.",
            strategy: "same-context",
          },
        ],
      });
    const { d, persist } = deps({ capture: vi.fn(async () => failed()), timeoutMs: 5_000 });
    const error = (await fetchSourceJson(URL_L, d).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-fetch-failed");
    expect(error.message).toContain("https://primesrc.test/api/v1/l?key=***");
    expect(error.message).toContain("could not reach the source endpoint");
    expect(error.message).toContain("Network error when attempting to fetch resource.");
    expect(error.message).toContain("check the container's connection");
    expect(error.message).not.toContain("HTTP 0");
    expect(error.message).not.toContain("no content type");
    expect(persist).toHaveBeenCalled();
  });

  it("never turns a challenge into JSON", async () => {
    const { d } = deps({
      capture: vi.fn(async () => capture({ json: [{ url: URL_L, ...challenge }] })),
      http: vi.fn(async () => challenge),
    });
    const value = await fetchSourceJson(URL_L, d).catch((e: unknown) => e);
    expect(value).toBeInstanceOf(Error);
    expect((value as Error).message).not.toMatch(/"servers"/);
  });
});
