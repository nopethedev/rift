import { afterEach, describe, expect, it, vi } from "vitest";
import { notReachedReason, runWithConcurrency, stoppedByChallengeReason, summarizeRows, testConcurrency } from "./concurrency";
import { selfTestSettled, selfTestView, startSelfTest, stopSelfTest, type SelfTestDeps } from "./selftest";
import { memoryStore } from "./cache";
import { streamtapeFixture } from "./fixtures";
import type { CaptureResult } from "./engine";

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

const blocked = () => captureOf({ html: "<title>Just a moment...</title>", title: "Just a moment...", challenge: "unsolved", requests: [] });

const servers = (n: number) => Array.from({ length: n }, (_, i) => ({ name: "Streamtape", key: `k${i + 1}`, quality: "720p" }));

const probe = (): typeof fetch =>
  (async () =>
    new Response(new Uint8Array(1024).fill(0x41), {
      status: 206,
      headers: { "content-range": "bytes 0-1023/1526089411", "content-type": "video/mp4" },
    })) as typeof fetch;

afterEach(() => {
  stopSelfTest("test cleanup");
  vi.unstubAllEnvs();
});

describe("the bounded worker pool", () => {
  it("never has more than the limit in flight and keeps the input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = [1, 2, 3, 4, 5, 6];
    const out = await runWithConcurrency(items, 2, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(out.map((s) => (s.ok ? s.value : null))).toEqual([10, 20, 30, 40, 50, 60]);
  });

  it("lets one row throw without cancelling the others", async () => {
    const out = await runWithConcurrency([1, 2, 3, 4], 2, async (n) => {
      if (n === 2) throw new Error("row 2 broke");
      return n;
    });
    expect(out[0]).toEqual({ ok: true, value: 1 });
    expect(out[1]).toEqual({ ok: false, error: "row 2 broke" });
    expect(out[2]).toEqual({ ok: true, value: 3 });
    expect(out[3]).toEqual({ ok: true, value: 4 });
  });

  it("parses WEB_DL_TEST_CONCURRENCY with a default of 3 and a hard max of 4", () => {
    expect(testConcurrency(undefined)).toBe(3);
    expect(testConcurrency("2")).toBe(2);
    expect(testConcurrency("9")).toBe(4);
    expect(testConcurrency("0")).toBe(3);
    expect(testConcurrency("nope")).toBe(3);
  });
});

describe("the run summary line", () => {
  it("counts rows, resolved, failed, not reached and groups the reasons", () => {
    const rows = [
      { outcome: "resolved" as const, reason: "no clearance · hls · challenge none" },
      { outcome: "failed" as const, reason: "no clearance · Streamtape challenge page never passed" },
      { outcome: "failed" as const, reason: "with clearance · Streamtape challenge page never passed" },
      { outcome: "pending" as const, reason: notReachedReason() },
    ];
    const line = summarizeRows(rows, 6);
    expect(line).toBe(
      "6 row(s) · 1 resolved · 2 failed · 3 not reached · reasons: Streamtape challenge page never passed (2)",
    );
  });

  it("says so when nothing failed", () => {
    expect(summarizeRows([{ outcome: "resolved", reason: "hls" }], 1)).toBe("1 row(s) · 1 resolved · 0 failed · 0 not reached · no failure reasons");
  });
});

function deps(over: Partial<SelfTestDeps> = {}): SelfTestDeps {
  return {
    role: "ADMIN",
    store: memoryStore(),
    lookup: async () => servers(3),
    link: async (key) => ({ link: `https://streamtape.com/e/${key}` }),
    capture: async () => captureOf(),
    fetchImpl: probe(),
    ...over,
  };
}

describe("test mode runs rows in parallel", () => {
  it("keeps the table in source order and runs no more than the limit at once", async () => {
    let inFlight = 0;
    let peak = 0;
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({
      concurrency: 2,
      lookup: async () => servers(4),
      capture: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return captureOf();
      },
    }));
    await selfTestSettled();
    const run = selfTestView(0).run!;
    expect(peak).toBeLessThanOrEqual(2);
    expect(run.servers.map((s) => s.name)).toEqual(["Streamtape", "Streamtape", "Streamtape", "Streamtape"]);
    expect(run.servers.every((s) => s.outcome === "resolved")).toBe(true);
    expect(run.summary).toContain("4 row(s) · 4 resolved · 0 failed · 0 not reached");
  });

  it("one row's error does not cancel the others, and the summary counts the reasons", async () => {
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({
      concurrency: 2,
      lookup: async () => servers(3),
      link: async (key) => {
        if (key === "k2") throw new Error("The source blocked the request: every strategy got a Cloudflare challenge instead of JSON");
        return { link: `https://streamtape.com/e/${key}` };
      },
      capture: async (pageUrl) => (pageUrl.endsWith("k3") ? blocked() : captureOf()),
    }));
    await selfTestSettled();
    const run = selfTestView(0).run!;
    expect(run.servers.map((s) => s.outcome)).toEqual(["resolved", "failed", "failed"]);
    expect(run.outcome).toBe("passed");
    expect(run.summary).toContain("3 row(s) · 1 resolved · 2 failed · 0 not reached");
  });

  it("Stop aborts every running row and leaves the rest as not reached, with no browser left", async () => {
    const aborts: AbortSignal[] = [];
    const capture = vi.fn(async (_pageUrl: string, _adapter: unknown, opts: { signal: AbortSignal }) => {
      aborts.push(opts.signal);
      await new Promise((_resolve, reject) => {
        if (opts.signal.aborted) return reject(new Error("the run was stopped"));
        opts.signal.addEventListener("abort", () => reject(new Error("the run was stopped")), { once: true });
      });
      return captureOf();
    });
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ concurrency: 2, lookup: async () => servers(4), capture }));
    const deadline = Date.now() + 2000;
    while (capture.mock.calls.length < 2 && Date.now() < deadline) await Promise.resolve();
    expect(capture.mock.calls.length).toBe(2);
    stopSelfTest("stopped by the admin");
    await selfTestSettled();
    const run = selfTestView(0).run!;
    expect(run.running).toBe(false);
    expect(run.outcome).toBe("stopped");
    expect(aborts.every((s) => s.aborted)).toBe(true);
    expect(capture.mock.calls.length).toBe(2); // rows 3 and 4 never started a browser
    expect(run.summary).toMatch(/4 row\(s\) · 0 resolved · 2 failed · 2 not reached/);
    expect(run.summary).toContain("the run was stopped (2)");
  });
});

describe("one unsolved challenge stops the rest of its host", () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ name: "Streamtape", key: `k${i + 1}`, quality: "720p" }));
  const deps = (over: Partial<SelfTestDeps> = {}): SelfTestDeps => ({
    role: "ADMIN",
    store: memoryStore(),
    lookup: async () => rows,
    link: async () => {
      throw new Error(
        "challenge: unsolved after 25.0 s: the source's link page stayed behind a Cloudflare challenge (no checkbox could be clicked).",
      );
    },
    capture: async () => captureOf(),
    fetchImpl: probe(),
    ...over,
  });

  it("asks the source once and marks every other row with the one reason", async () => {
    // One row at a time, so the first failure is the first row and the rest never start.
    vi.stubEnv("WEB_DL_TEST_CONCURRENCY", "1");
    const link = vi.fn(async () => {
      throw new Error(
        "challenge: unsolved after 25.0 s: the source's link page stayed behind a Cloudflare challenge (no checkbox could be clicked).",
      );
    });
    const capture = vi.fn(async () => captureOf());
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ link, capture }));
    await selfTestSettled();
    const final = selfTestView(0).run!;

    expect(link).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
    expect(final.servers[0].outcome).toBe("failed");
    expect(final.servers[0].reason).toContain("challenge: unsolved after 25.0 s");
    const rest = final.servers.slice(1);
    expect(rest).toHaveLength(20);
    for (const row of rest) {
      expect(row.outcome).toBe("pending");
      expect(row.reason).toBe(stoppedByChallengeReason("the source", "challenge: unsolved after 25.0 s"));
      expect(row.reason).toContain("the source could not pass the challenge");
    }
    expect(new Set(rest.map((r) => r.reason)).size).toBe(1);
    expect(final.summary).toMatch(/1 failed/);
    expect(final.summary).toMatch(/20 not reached/);
  });

  it("stops only that host: another host still gets its row", async () => {
    vi.stubEnv("WEB_DL_TEST_CONCURRENCY", "1");
    const mixed = [{ name: "Streamtape", key: "k1" }, { name: "Streamtape", key: "k2" }, { name: "Mixdrop", key: "k3" }];
    const link = vi.fn(async (key: string) => ({
      link: key === "k3" ? "https://mixdrop.co/e/abc123" : "https://streamtape.com/e/abc123",
    }));
    // Only the Streamtape page stays behind the challenge; the Mixdrop page opens normally.
    const capture = vi.fn(async (pageUrl: string) =>
      pageUrl.includes("streamtape")
        ? captureOf({
            html: "<title>Just a moment...</title>",
            title: "Just a moment...",
            requests: [],
            challenge: "unsolved",
            challengeInfo: { state: "unsolved", how: "unsolved", seconds: 12.0 },
          })
        : captureOf(),
    );
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ lookup: async () => mixed, link, capture }));
    await selfTestSettled();
    const final = selfTestView(0).run!;
    // k2 is stopped before the link call, so the source is asked for k1 and k3 only.
    expect(link).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(2); // Streamtape k1 and Mixdrop k3; k2 never opened a browser
    expect(final.servers[1].outcome).toBe("pending");
    expect(final.servers[1].reason).toContain("Streamtape could not pass the challenge (challenge: unsolved after 12.0 s)");
    expect(final.servers[2].reason).not.toContain("could not pass the challenge");
  });
});
