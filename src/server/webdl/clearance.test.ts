import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearClearance, getClearance, normalizeClearance, saveClearance } from "./clearance";
import { forgetSourceSessions, fetchJsonFromPage, fetchSourceJson } from "./sources/session";
import type { CaptureResult } from "./engine";
import { CHALLENGE_HTML, MOVIE_LINK } from "./sources/fixtures";

const URL_L = "https://primesrc.test/api/v1/l?key=_ot5l";
const PAIR = { cookie: "cf_clearance=abc123; __cf_bm=def456", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/158.0" };

function memory() {
  let saved = { webdlClearance: "", webdlClearanceUA: "" };
  return {
    read: async () => ({ ...saved }),
    write: vi.fn(async (patch: { webdlClearance: string; webdlClearanceUA: string }) => {
      saved = { ...saved, ...patch };
    }),
    current: () => ({ ...saved }),
  };
}

function capture(over: Partial<CaptureResult> = {}): CaptureResult {
  return {
    finalUrl: "https://primesrc.test/",
    title: "",
    html: "",
    requests: [],
    userAgent: PAIR.userAgent,
    cookies: "cf_clearance=from-browser",
    challenge: "none",
    log: ["loaded"],
    json: [],
    ...over,
  };
}

beforeEach(() => {
  forgetSourceSessions();
  delete process.env.WEB_DL_CLEARANCE;
  delete process.env.WEB_DL_CLEARANCE_UA;
});
afterEach(() => {
  delete process.env.WEB_DL_CLEARANCE;
  delete process.env.WEB_DL_CLEARANCE_UA;
});

describe("storing the clearance pair", () => {
  it("saves the cookie and the user agent, reads them back, and never needs a restart", async () => {
    const store = memory();
    await saveClearance("Cookie: cf_clearance=abc123; __cf_bm=def456\n", "  Mozilla/5.0 (X11; Linux x86_64)  ", { write: store.write });
    expect(store.current()).toEqual({ webdlClearance: PAIR.cookie, webdlClearanceUA: "Mozilla/5.0 (X11; Linux x86_64)" });
    const pair = await getClearance({ read: store.read });
    expect(pair).toMatchObject({ cookie: PAIR.cookie, userAgent: "Mozilla/5.0 (X11; Linux x86_64)", source: "settings" });
  });

  it("falls back to WEB_DL_CLEARANCE when Settings is empty", async () => {
    process.env.WEB_DL_CLEARANCE = "cf_clearance=env123";
    process.env.WEB_DL_CLEARANCE_UA = "Mozilla/5.0 (env)";
    const pair = await getClearance({ read: async () => ({ webdlClearance: "", webdlClearanceUA: "" }) });
    expect(pair).toMatchObject({ cookie: "cf_clearance=env123", userAgent: "Mozilla/5.0 (env)", source: "env" });
    expect(await getClearance({ read: async () => ({ webdlClearance: "", webdlClearanceUA: "" }) })).not.toBeNull();
  });

  it("keeps a default user agent when only the cookie is pasted, and refuses text that is not a cookie", async () => {
    const pair = normalizeClearance("cf_clearance=abc", "");
    expect(pair?.userAgent.length).toBeGreaterThan(10);
    expect(normalizeClearance("just some text", "ua")).toBeNull();
    const store = memory();
    await expect(saveClearance("", "", { write: store.write })).rejects.toThrow(/cf_clearance/);
    await expect(saveClearance("not a cookie", "ua", { write: store.write })).rejects.toThrow(/cookie/);
    expect(store.write).not.toHaveBeenCalled();
  });

  it("clears the pair and logs one line", async () => {
    const store = memory();
    await saveClearance(PAIR.cookie, PAIR.userAgent, { write: store.write });
    const log = vi.fn();
    await clearClearance("primesrc.me answered HTTP 403", { write: store.write, log });
    expect(store.current()).toEqual({ webdlClearance: "", webdlClearanceUA: "" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("clearance expired");
    expect(log.mock.calls[0][0]).not.toContain("cf_clearance=");
  });
});

describe("using the clearance pair", () => {
  it("passes the cookie and user agent to the browser page that runs the /l call, and keeps them on the answer", async () => {
    const captureFn = vi.fn(async (_opts: { cookies?: string; userAgent?: string } = {}) => capture({ json: [{ url: URL_L, status: 200, body: MOVIE_LINK, strategy: "same-context" }] }));
    const res = await fetchJsonFromPage(URL_L, { capture: captureFn, clearance: async () => ({ ...PAIR, source: "settings" }), clear: vi.fn() });
    expect(captureFn).toHaveBeenCalledTimes(1);
    expect(captureFn.mock.calls[0][0]).toMatchObject({ cookies: PAIR.cookie, userAgent: PAIR.userAgent });
    expect(res.clearance).toBe(true);
    expect(res.body).toBe(MOVIE_LINK);
  });

  it("sends the pair on the plain source request too, with the same user agent", async () => {
    const captureFn = vi.fn(async (_opts: { cookies?: string; userAgent?: string } = {}) => capture({ json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML, strategy: "same-context" }] }));
    const http = vi.fn(async () => ({ status: 200, body: MOVIE_LINK, contentType: "application/json" }));
    const res = await fetchSourceJson(URL_L, {
      capture: captureFn,
      http,
      clearance: async () => ({ ...PAIR, source: "settings" }),
      clear: vi.fn(async () => undefined),
    });
    expect(captureFn.mock.calls[0][0]).toMatchObject({ cookies: PAIR.cookie, userAgent: PAIR.userAgent });
    // Strategy 2 replays the session the browser exported (which includes cf_clearance) with the same user agent.
    expect(http).toHaveBeenCalledWith(URL_L, expect.stringContaining("cf_clearance="), PAIR.userAgent);
    expect(res.strategy).toBe("clearance-http");
  });

  it("deletes the pair on a 403 and falls back to the normal path without it", async () => {
    let n = 0;
    const captureFn = vi.fn(async (_opts: { cookies?: string; userAgent?: string } = {}) => {
      n += 1;
      return n === 1
        ? capture({ json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML, strategy: "same-context" }] })
        : capture({ json: [{ url: URL_L, status: 200, body: MOVIE_LINK, strategy: "same-context" }] });
    });
    const clear = vi.fn(async () => undefined);
    const res = await fetchJsonFromPage(URL_L, { capture: captureFn, clearance: async () => ({ ...PAIR, source: "settings" }), clear });
    expect(clear).toHaveBeenCalledWith(403, URL_L);
    expect(captureFn).toHaveBeenCalledTimes(2);
    expect(captureFn.mock.calls[1][0]).toMatchObject({ cookies: undefined, userAgent: undefined });
    expect(res.clearance).toBe(false);
    expect(res.body).toBe(MOVIE_LINK);
  });

  it("clears the pair when the plain request answers 403 and then reports the challenge in one sentence", async () => {
    const captureFn = vi.fn(async (_opts: { cookies?: string; userAgent?: string } = {}) => capture({ json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML, strategy: "same-context" }] }));
    const http = vi.fn(async () => ({ status: 403, body: CHALLENGE_HTML, contentType: "text/html" }));
    const clear = vi.fn(async () => undefined);
    await expect(
      fetchSourceJson(URL_L, { capture: captureFn, http, clearance: async () => ({ ...PAIR, source: "settings" }), clear }),
    ).rejects.toThrow(/Cloudflare challenge/);
    expect(clear).toHaveBeenCalledWith(403, URL_L);
  });
});
