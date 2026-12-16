/**
 * The test mode must not need a saved `cf_clearance` cookie: the browser passes the challenge by itself. With no cookie
 * stored and no `WEB_DL_CLEARANCE` in the environment, the clearance step is neutral information (never a green pass),
 * and the whole run still reaches "passed". The capture is also never handed a cookie: the browser's own session is what
 * it uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selfTestSettled, selfTestView, startSelfTest, stopSelfTest, type SelfTestDeps } from "./selftest";
import { memoryStore } from "./cache";
import { streamtapeFixture } from "./fixtures";
import type { CaptureResult } from "./engine";
import { WebdlError, type HostAdapter } from "./types";

const fixture = streamtapeFixture();

function captureOf(over: Partial<CaptureResult> = {}): CaptureResult {
  return {
    finalUrl: fixture.pageUrl,
    title: fixture.title,
    html: fixture.html,
    requests: fixture.requests,
    userAgent: fixture.userAgent,
    cookies: fixture.cookies,
    // The browser got through the challenge on its own: no cookie was handed to it.
    challenge: "solved",
    challengeInfo: { state: "solved", how: "itself", seconds: 3.2 },
    log: [],
    json: [],
    ...over,
  };
}

const probe = (): typeof fetch =>
  (async () =>
    new Response(new Uint8Array(1024).fill(0x41), {
      status: 206,
      headers: { "content-range": "bytes 0-1023/1526089411", "content-type": "video/mp4" },
    })) as typeof fetch;

const deps = (over: Partial<SelfTestDeps> = {}): SelfTestDeps => ({
  role: "ADMIN",
  store: memoryStore(),
  lookup: async () => [{ name: "Streamtape", key: "k1", quality: "720p" }],
  link: async () => ({ link: "https://streamtape.com/e/abc123" }),
  capture: async (_pageUrl: string, _adapter: HostAdapter, { onFrame }) => {
    onFrame({ data: "AAAA", url: "https://streamtape.com/e/abc123" });
    return captureOf();
  },
  fetchImpl: probe(),
  ...over,
});

const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ["WEB_DL_CLEARANCE", "WEB_DL_CLEARANCE_UA"]) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  stopSelfTest("test cleanup");
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("test mode without a clearance cookie", () => {
  it("reaches a pass and keeps the clearance step at info, never at pass", async () => {
    startSelfTest({ id: "tt0241527", type: "movie" }, deps());
    await selfTestSettled();
    const run = selfTestView(0).run!;

    const clearance = run.steps.find((s) => s.id === "clearance")!;
    expect(clearance.state).toBe("info");
    // The step names the saved-cookie state and what the challenge did, so no log is needed.
    expect(clearance.detail).toContain("no clearance saved: the browser must pass the challenge");
    expect(clearance.detail).toContain("challenge");

    // Nothing failed: the browser does the challenge, so no step depends on the cookie.
    expect(run.steps.map((s) => s.state)).not.toContain("fail");
    expect(run.steps.filter((s) => s.state === "pass")).toHaveLength(5);
    expect(run.outcome).toBe("passed");
    expect(run.error).toBeNull();
    // The row says out loud that no clearance was used, and the page still resolved.
    expect(run.servers[0].outcome).toBe("resolved");
    expect(run.servers[0].reason).toMatch(/^no clearance · /);
  });

  it("shows cfsolve in the clearance step and the row when it cleared the source link", async () => {
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        link: async () => ({
          link: "https://streamtape.com/e/abc123",
          challenge: { state: "solved", how: "cfsolve", seconds: 1.2, summary: "cfsolve: clearance ok" },
        }),
      }),
    );
    await selfTestSettled();
    const run = selfTestView(0).run!;
    const clearance = run.steps.find((s) => s.id === "clearance")!;
    expect(clearance.detail).toContain("challenge cleared by cfsolve in 1.2 s");
    expect(clearance.detail).toContain("cfsolve: clearance ok");
    expect(run.servers[0].outcome).toBe("resolved");
    expect(run.servers[0].reason).toContain("cfsolve: clearance ok");
    expect(run.outcome).toBe("passed");
  });

  it("keeps cfsolve's failure in the row, the clearance step, and the stopped rows", async () => {
    const note = "cfsolve: failed (exit 1: boom)";
    const error = Object.assign(
      new WebdlError(
        "challenge: unsolved after 51.2 s — cfsolve: failed (exit 1: boom) — cloudflare challenge on the source endpoint — " +
          "waiting for cloudflare to clear itself (no checkbox on the page) · still spinning when the budget ran out " +
          "(EzSolver was not asked: no Turnstile sitekey was found on the spinner page) · https://primesrc.me/api/v1/l?key=*** · " +
          "HTTP 403 · text/html · Performing security verification",
        502,
        "source-challenge",
      ),
      { solver: note },
    );
    startSelfTest(
      { id: "tt0241527", type: "movie" },
      deps({
        concurrency: 2,
        lookup: async () => [
          { name: "PrimeVid B", key: "aK5a0" },
          { name: "PrimeVid B", key: "k2" },
        ],
        link: async () => {
          throw error;
        },
      }),
    );
    await selfTestSettled();
    const run = selfTestView(0).run!;
    const clearance = run.steps.find((s) => s.id === "clearance")!;
    expect(run.servers[0].outcome).toBe("failed");
    expect(run.servers[0].reason).toContain(note);
    expect(run.servers[0].reason).toContain("request: https://primesrc.me/api/v1/l?key=aK5a0");
    expect(run.servers[1].reason).toContain(note);
    expect(clearance.detail).toContain(note);
  });

  it("hands the browser no cookie: the capture gets frames, a frame-error line and a signal only", async () => {
    const capture = vi.fn(async (_pageUrl: string, _adapter: HostAdapter, _opts: { onFrame: (f: { data: string; url: string }) => void; signal: AbortSignal }) => captureOf());
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ capture }));
    await selfTestSettled();
    const run = selfTestView(0).run!;

    expect(capture).toHaveBeenCalledTimes(1);
    const options = capture.mock.calls[0][2];
    expect(Object.keys(options).sort()).toEqual(["onFrame", "onFrameError", "signal"]);
    expect(run.outcome).toBe("passed");
  });
});
