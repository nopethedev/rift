/**
 * The admin test-mode step machine, with every outside call injected: the real source, the host page capture and the
 * ranged probe. The browser proof script covers the real run; these tests cover the states, the lock and the gate.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  blockedReason,
  isSelfTestRunning,
  selfTestSettled,
  selfTestView,
  startSelfTest,
  stopSelfTest,
  type SelfTestDeps,
} from "./selftest";
import { memoryStore } from "./cache";
import { streamtapeFixture } from "./fixtures";
import type { CaptureResult } from "./engine";
import { challengeSentence, type HostAdapter } from "./types";
import { primesrcProvider } from "./sources/primesrc";
import { NO_ROUTE_LABEL, SOURCE_ROUTES, type SourceLookup } from "./sources/types";

const fixture = streamtapeFixture();

function captureOf(over: Partial<CaptureResult> = {}): CaptureResult {
  return {
    finalUrl: fixture.pageUrl,
    title: fixture.title,
    html: fixture.html,
    requests: fixture.requests,
    userAgent: fixture.userAgent,
    cookies: fixture.cookies,
    challenge: "none",
    log: [],
    json: [],
    ...over,
  };
}

const servers = [{ name: "Streamtape", key: "k1", quality: "720p" }, { name: "Unknownhost", key: "k2" }];
const probe = (body = new Uint8Array(1024).fill(0x41)): typeof fetch =>
  (async () =>
    new Response(body, {
      status: 206,
      headers: { "content-range": "bytes 0-1023/1526089411", "content-type": "video/mp4" },
    })) as typeof fetch;

const deps = (over: Partial<SelfTestDeps> = {}): SelfTestDeps => ({
  role: "ADMIN",
  store: memoryStore(),
  lookup: async () => servers,
  link: async () => ({ link: "https://streamtape.com/e/abc123" }),
  capture: async (_pageUrl: string, _adapter: HostAdapter, { onFrame }) => {
    onFrame({ data: "AAAA", url: "https://streamtape.com/e/abc123" });
    onFrame({ data: "BBBB", url: "https://streamtape.com/e/abc123" });
    return captureOf();
  },
  fetchImpl: probe(),
  ...over,
});

const run = () => startSelfTest({ id: "tt0241527", type: "movie" }, deps());

afterEach(() => {
  stopSelfTest("test cleanup");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("test mode", () => {
  it("passes every step on a real capture and a real ranged answer", async () => {
    const view = run();
    expect(view.running).toBe(true);
    await selfTestSettled();
    const final = selfTestView(0).run!;
    // No clearance is saved here, so the clearance step is neutral information, not a pass.
    expect(final.steps.map((s) => s.state)).toEqual(["pass", "pass", "pass", "pass", "pass", "info"]);
    expect(final.outcome).toBe("passed");
    const source = final.steps[0];
    expect(source.detail).toContain("2 server(s): Streamtape, Unknownhost");
    expect(source.cache).toBe("miss");
    expect(final.steps[1].detail).toContain("1 server(s) tried, 1 resolved");
    expect(final.servers.map((s) => [s.name, s.outcome])).toEqual([["Streamtape", "resolved"], ["Unknownhost", "failed"]]);
    expect(final.servers[1].reason).toContain("no host adapter");
    expect(final.steps[2].detail).toMatch(/^https?:\/\//);
    expect(final.steps[3].detail).toContain("HTTP 206");
    expect(final.steps[3].detail).toContain("Content-Range bytes 0-1023/1526089411");
    expect(final.steps[3].detail).toContain("video/mp4");
    expect(final.steps[3].detail).toContain("41 41 41 41");
    expect(final.steps[4].detail).toContain("Cookie: [redacted]");
    expect(isSelfTestRunning()).toBe(false);
  });

  it("reads a lookup with no route or a plain server list in plain words, never reading 'label'", async () => {
    vi.spyOn(primesrcProvider, "lookupResult")
      .mockResolvedValueOnce(servers as unknown as SourceLookup)
      .mockResolvedValueOnce({ servers: [{ name: "Streamtape", key: "k1" }] } as unknown as SourceLookup);
    const d = deps();
    delete d.lookup;
    for (let i = 0; i < 2; i++) {
      startSelfTest({ id: "tt0241527", type: "movie" }, d);
      await selfTestSettled();
      const final = selfTestView(0).run!;
      expect(final.steps[0].state).toBe("pass");
      expect(final.steps[0].detail).toContain(NO_ROUTE_LABEL);
      expect(final.steps[0].detail).not.toContain("reading 'label'");
      expect(final.outcome).toBe("passed");
    }
  });

  it("fails step 1 in plain words when a lookup has no server list", async () => {
    vi.spyOn(primesrcProvider, "lookupResult").mockResolvedValue({ route: SOURCE_ROUTES.api } as unknown as SourceLookup);
    const d = deps();
    delete d.lookup;
    startSelfTest({ id: "tt0241527", type: "movie" }, d);
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(final.steps[0].state).toBe("fail");
    expect(final.steps[0].detail).toContain("returned no servers for this id");
    expect(final.steps[0].detail).not.toContain("Cannot read properties");
    expect(final.outcome).toBe("failed");
  });

  it("a second run serves the host link from the cache and starts no browser", async () => {
    const store = memoryStore();
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ store }));
    await selfTestSettled();

    const capture = vi.fn(async (_p: string, _a: HostAdapter) => captureOf());
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ store, capture }));
    await selfTestSettled();
    const final = selfTestView(0).run!;

    expect(capture).not.toHaveBeenCalled();
    expect(final.steps[2].cache).toBe("hit");
    expect(final.steps[2].detail).toContain("no browser started");
    expect(final.steps[0].cache).toBe("miss"); // the injected lookup bypasses the source cache
    expect(final.outcome).toBe("passed");
  });

  it("opens a host page given by hand instead of asking the source for a link", async () => {
    const link = vi.fn(async () => ({ link: "https://streamtape.com/e/never" }));
    startSelfTest({ id: "tt0241527", type: "movie", pageUrl: "https://streamtape.com/e/abc123" }, deps({ link }));
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(link).not.toHaveBeenCalled();
    expect(final.servers[0].adapter).toBe("streamtape");
    expect(final.outcome).toBe("passed");
  });

  it("turns a blocked source link into one plain sentence", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        link: async () => {
          throw new Error("The source blocked the request: every strategy got a Cloudflare challenge instead of JSON (strategy 1: HTTP 403)");
        },
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(final.outcome).toBe("failed");
    expect(final.error).toContain("None of the 2 servers resolved");
    // Every row now says whether the saved clearance cookie was used, then the reason.
    expect(final.error).toMatch(/Streamtape: (with|no) clearance · The source blocked the request/);
  });

  it("fails step 3 with one plain sentence when a challenge page blocks the host", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        capture: async () =>
          captureOf({
            html: "<html><head><title>Just a moment...</title></head><body>checking your browser</body></html>",
            title: "Just a moment...",
            requests: [],
            challenge: "unsolved",
          }),
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(final.outcome).toBe("failed");
    expect(final.steps[1].state).toBe("fail");
    expect(final.error).toContain("challenge page that never passed");
    expect(final.error).toContain("Just a moment...");
    expect(final.error).not.toContain("WebdlError");
    expect(final.servers[0].outcome).toBe("failed");
    expect(final.steps[3].state).toBe("pending");
  });

  it("leads a host challenge failure with challenge: unsolved after N s and stops the host", async () => {
    vi.stubEnv("WEB_DL_TEST_CONCURRENCY", "1");
    const capture = vi.fn(async () =>
      captureOf({
        html: "<html><head><title>Just a moment...</title></head><body>checking your browser</body></html>",
        title: "Just a moment...",
        requests: [],
        challenge: "unsolved",
        challengeInfo: { state: "unsolved", how: "unsolved", seconds: 25.0 },
      }),
    );
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        lookup: async () => [
          { name: "Streamtape", key: "k1" },
          { name: "Streamtape", key: "k2" },
        ],
        capture,
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(capture).toHaveBeenCalledTimes(1);
    expect(final.servers[0].reason).toContain("challenge: unsolved after 25.0 s: Streamtape blocked the browser");
    expect(final.servers[1].outcome).toBe("pending");
    expect(final.servers[1].reason).toContain("Streamtape could not pass the challenge (challenge: unsolved after 25.0 s)");
  });

  it("names an hCaptcha frame and a missing pass_md5", () => {
    const captcha = captureOf({ html: "<div class='h-captcha'></div>", title: "Voe", requests: [] });
    expect(blockedReason(captcha, "Voe")).toContain("hCaptcha frame");
    const voe = captureOf({ html: "<html>player</html>", title: "Voe", requests: [], challenge: "solved" });
    expect(blockedReason(voe, "Voe")).toContain("pass_md5");
  });

  it("a run that passes 3 minutes is stopped and marked failed", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        timeoutMs: 60,
        capture: (_p: string, _a: HostAdapter, { signal }) =>
          new Promise<CaptureResult>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
      }),
    );
    await selfTestSettled(2000);
    const final = selfTestView(0).run!;
    expect(final.outcome).toBe("timed out");
    expect(final.error).toContain("timed out after");
    expect(final.running).toBe(false);
  });

  it("refuses a second run while one is going", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({ capture: (_p: string, _a: HostAdapter, { signal }) => new Promise<CaptureResult>((_r, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))) }),
    );
    expect(() => run()).toThrow(/a test is already running/);
    stopSelfTest();
    await selfTestSettled();
    expect(isSelfTestRunning()).toBe(false);
  });

  it("is admin only", () => {
    expect(() => startSelfTest({ id: "tt0241527", type: "movie" }, deps({ role: "USER" }))).toThrow(/Admin only/);
  });

  it("sends frames as {seq, url, data, stepId} and keeps one per step after the run", async () => {
    startSelfTest({ id: "tt0241527", type: "movie" }, deps());
    await selfTestSettled();
    const view = selfTestView(0);
    expect(view.frames).toHaveLength(1);
    const f = view.frames[0];
    expect(typeof f.seq).toBe("number");
    expect(f.url).toBe("https://streamtape.com/e/abc123");
    expect(f.data).toBe("BBBB");
    expect(f.stepId).toBe("adapter"); // the browser that opened the host page ran in step 2
    expect(view.run!.frames).toBe(2); // delivered count, not the kept list
    expect(view.run!.stepFrames.map((s) => s.stepId)).toEqual(["adapter", "capture"]);
    expect(view.run!.stepFrames[1].data).toBe("BBBB"); // the winner's page is kept under step 3 too
    expect(selfTestView(f.seq).frames).toEqual([]);
  });

  it("keeps a row pending until its browser starts, and says so in the summary", async () => {
    let release = () => {};
    let calls = 0;
    const gate = new Promise<void>((r) => (release = r));
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        concurrency: 1,
        lookup: async () => [
          { name: "Streamtape", key: "k1", quality: "720p" },
          { name: "Streamtape", key: "k2", quality: "720p" },
        ],
        capture: async () => {
          calls += 1;
          if (calls === 2) throw new Error("the page was blocked");
          await gate;
          return captureOf();
        },
      }),
    );
    const deadline = Date.now() + 2000;
    while ((selfTestView(0).run?.servers[0]?.outcome ?? "pending") === "pending" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    const mid = selfTestView(0).run!;
    expect(mid.servers.map((s) => s.outcome)).toEqual(["running", "pending"]);
    expect(mid.servers[1].reason).toContain("not started");
    release();
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(final.servers.map((s) => s.outcome)).toEqual(["resolved", "failed"]);
    expect(final.summary).toContain("2 row(s) · 1 resolved · 1 failed · 0 not reached");
  });

  it("names the source request, its real cause and the next step, never a bare 'fetch failed'", async () => {
    const dns = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND primesrc.me"), { code: "ENOTFOUND" }),
    });
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        lookup: async () => {
          throw dns;
        },
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(final.outcome).toBe("failed");
    expect(final.steps[0].state).toBe("fail");
    const detail = final.steps[0].detail;
    // The URL that was called, the cause, and what the admin can do about it.
    expect(detail).toContain("https://primesrc.me/api/v1/s?imdb=tt0241527&type=movie");
    expect(detail).toContain("the DNS lookup failed");
    expect(detail).toContain("ENOTFOUND");
    expect(detail).toContain("1.1.1.1");
    expect(detail).not.toBe("fetch failed");
    // The step keeps its cache line and then the honest failure sentence; the run error is the sentence alone.
    expect(detail).toContain("cache miss — ");
    expect(final.error).toContain("the DNS lookup failed");
    expect(final.error).not.toBe("fetch failed");
  });

  it("names the link request in the row when the source link call fails", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        link: async () => {
          throw new Error("the page never answered");
        },
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    expect(final.servers[0].outcome).toBe("failed");
    expect(final.servers[0].reason).toContain("the page never answered");
    expect(final.servers[0].reason).toContain("request: https://primesrc.me/api/v1/l?key=k1");
  });

  it("stops every waiting server row on one stuck source challenge and asks the link endpoint once", async () => {
    vi.stubEnv("WEB_DL_TEST_CONCURRENCY", "3");
    const stuck = new Error(
      "challenge: unsolved after 90.0 s — cloudflare challenge on the source endpoint — waiting for cloudflare to clear itself (no checkbox on the page) · still spinning when the budget ran out · https://primesrc.me/api/v1/l?key=*** · HTTP 403 · text/html · Performing security verification",
    );
    const link = vi.fn(async () => {
      throw stuck;
    });
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        link,
        lookup: async () => [
          { name: "PrimeVid B", key: "aK5a0" },
          { name: "PrimeVid B", key: "k2" },
          { name: "PrimeVid B", key: "k3" },
        ],
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    // One browser asks the source link endpoint; the rows that started beside it wait for it and stop.
    expect(link).toHaveBeenCalledTimes(1);
    expect(final.servers[0].outcome).toBe("failed");
    expect(final.servers[0].reason).toContain("still spinning when the budget ran out");
    expect(final.servers[0].reason).toContain("request: https://primesrc.me/api/v1/l?key=aK5a0");
    expect(final.servers[1].outcome).toBe("pending");
    expect(final.servers[1].reason).toBe(
      "not reached: the source could not pass the challenge (challenge: unsolved after 90.0 s), so this row was not tried",
    );
    expect(final.servers[2].outcome).toBe("pending");
    expect(final.error).toContain("None of the 3 servers resolved");
    expect(final.error).toContain("PrimeVid B: no clearance · challenge: unsolved after 90.0 s");
  });
});

describe("the challenge sentence on the page", () => {
  it("says the three outcomes with the time they took", () => {
    expect(challengeSentence({ state: "solved", how: "itself", seconds: 3.2 })).toBe("challenge cleared itself in 3.2 s");
    expect(challengeSentence({ state: "solved", how: "click", seconds: 5.8 })).toBe("challenge cleared after the click in 5.8 s");
    expect(challengeSentence({ state: "unsolved", how: "unsolved", seconds: 20 })).toBe("challenge: unsolved after 20.0 s");
    expect(challengeSentence(null)).toBe("no challenge result yet");
  });

  it("shows the browser's own result on the clearance step, which stays info", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        capture: async (_p: string, _a: HostAdapter, { onFrame }) => {
          onFrame({ data: "AAAA", url: "https://streamtape.com/e/abc123" });
          return captureOf({ challenge: "solved", challengeInfo: { state: "solved", how: "itself", seconds: 3.2 } });
        },
      }),
    );
    await selfTestSettled();
    const final = selfTestView(0).run!;
    const clearance = final.steps[5];
    expect(clearance.state).toBe("info");
    expect(clearance.detail).toContain("challenge cleared itself in 3.2 s");
    expect(final.outcome).toBe("passed");
  });
});
