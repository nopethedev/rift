/**
 * The last mile, offline: resume with Range, a server that ignores Range, byte-count verification, cleanup on failure
 * and cancel, and the temp file going away after the move. ffprobe is off (`probe: false`): these tests are about bytes.
 */
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFile, resolveConnections } from "./transfer";
import { stateFileFor, writeState } from "./resume";

const MB = 1024 * 1024;
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "webdl-transfer-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const bytes = (n: number, seed = 7) => Buffer.alloc(n, seed);

/** A response whose body is a real stream, cut off after `failAfter` bytes with a socket error. */
function cutBody(buf: Buffer, failAfter?: number, status = 200, headers: Record<string, string> = {}): Response {
  const all = new Uint8Array(buf);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (failAfter === undefined) {
        controller.enqueue(all);
        controller.close();
        return;
      }
      controller.enqueue(all.subarray(0, failAfter));
      // Let the writer take the first chunk before the connection breaks.
      setTimeout(() => controller.error(new Error("socket hang up")), 5);
    },
  });
  return new Response(stream, { status, headers: { "content-length": String(buf.length), ...headers } });
}

function wholeBody(buf: Buffer, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(buf), { status, headers: { "content-length": String(buf.length), ...headers } });
}

type MockFetch = typeof fetch & { mock: { calls: [string, RequestInit?][] } };
const mockFetch = (fn: (url: string, init?: RequestInit) => Promise<Response>): MockFetch => vi.fn(fn) as unknown as MockFetch;

const segmentFor = (temp: string, index: number) => `${temp}.part.${index}`;

const exists = async (file: string) => {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
};

describe("downloadFile", () => {
  it("resumes a dropped connection with Range and verifies the size", async () => {
    const url = "https://cdn.test/v.mp4";
    const full = bytes(30);
    const calls: { range?: string }[] = [];
    const fetchImpl = mockFetch(async (_url, init) => {
      const range = (init?.headers as Record<string, string>)?.Range;
      calls.push({ range });
      if (!range) return cutBody(full, 12);
      return wholeBody(full.subarray(12), 206, { "content-range": "bytes 12-29/30" });
    });

    const temp = path.join(dir, "movie.mkv.part");
    const final = path.join(dir, "movie.mkv");
    const progress: number[] = [];
    const result = await downloadFile({
      url,
      headers: { Referer: "https://streamtape.com/e/x", Cookie: "a=b" },
      temp,
      final,
      probe: false,
      connections: 1,
      fetchImpl,
      onProgress: (p) => progress.push(p.bytes),
    });

    expect(calls).toEqual([{ range: undefined }, { range: "bytes=12-" }]);
    expect(result.bytes).toBe(30);
    expect(result.total).toBe(30);
    expect(result.requests.map((r) => [r.status, r.range, r.wrote])).toEqual([
      [200, undefined, 12],
      [206, "bytes=12-", 18],
    ]);
    expect((await readFile(final)).length).toBe(30);
    expect((await readFile(final)).subarray(0, 12).equals(full.subarray(0, 12))).toBe(true);
    expect(await exists(temp)).toBe(false);
    expect(progress.at(-1)).toBe(30);
    // The captured headers go out on every request.
    expect((fetchImpl.mock.calls[0][1]?.headers as Record<string, string>).Referer).toBe("https://streamtape.com/e/x");
    expect((fetchImpl.mock.calls[1][1]?.headers as Record<string, string>).Cookie).toBe("a=b");
  });

  it("restarts cleanly when the server ignores Range (200 instead of 206)", async () => {
    const url = "https://cdn.test/v.mp4";
    const full = bytes(40, 9);
    const calls: { range?: string }[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range;
      calls.push({ range });
      if (!range) return cutBody(full, 15);
      // Range ignored: the whole file comes back with 200.
      return wholeBody(full);
    }) as unknown as typeof fetch;

    const temp = path.join(dir, "movie.part");
    const final = path.join(dir, "movie.mkv");
    const result = await downloadFile({ url, headers: {}, temp, final, probe: false, connections: 1, fetchImpl });

    expect(calls).toEqual([{ range: undefined }, { range: "bytes=15-" }]);
    expect(result.bytes).toBe(40);
    expect(result.requests[1]).toMatchObject({ status: 200, range: "bytes=15-", wrote: 40 });
    const saved = await readFile(final);
    expect(saved.length).toBe(40);
    // No duplicated head: the second write started at byte 0.
    expect(saved.equals(full)).toBe(true);
    expect(await exists(temp)).toBe(false);
  });

  it("fails with the real byte counts and leaves no file when every attempt drops", async () => {
    const full = bytes(100);
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range;
      const start = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
      return cutBody(full.subarray(start), 10, range ? 206 : 200, range ? { "content-range": `bytes ${start}-99/100` } : {});
    }) as unknown as typeof fetch;
    const temp = path.join(dir, "movie.part");
    const final = path.join(dir, "movie.mkv");

    await expect(downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final, probe: false, connections: 1, retries: 1, fetchImpl })).rejects.toThrow(
      /stopped at 20 of 100 byte\(s\) after 2 request\(s\)/,
    );
    expect(await exists(temp)).toBe(false);
    expect(await exists(final)).toBe(false);
  });

  it("fails on a size mismatch and says how many bytes arrived", async () => {
    const fetchImpl = vi.fn(async () => wholeBody(bytes(10), 200, { "content-length": "50" })) as unknown as typeof fetch;
    const temp = path.join(dir, "movie.part");
    await expect(
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final: path.join(dir, "m.mkv"), probe: false, connections: 1, retries: 0, fetchImpl }),
    ).rejects.toThrow(/stopped at 10 of 50 byte\(s\)/);
    expect(await exists(temp)).toBe(false);
  });

  it("removes the partial file when the job is cancelled mid-download", async () => {
    const abort = new AbortController();
    let sent = 0;
    const fetchImpl = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent++;
          if (sent > 2) {
            abort.abort();
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": "1048576" } });
    }) as unknown as typeof fetch;

    const temp = path.join(dir, "movie.part");
    await expect(
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final: path.join(dir, "m.mkv"), probe: false, connections: 1, retries: 2, fetchImpl, signal: abort.signal }),
    ).rejects.toThrow(/cancelled/i);
    expect(await exists(temp)).toBe(false);
  });

  it("stops at the size cap and removes what it wrote", async () => {
    const fetchImpl = vi.fn(async () => wholeBody(bytes(5 * MB))) as unknown as typeof fetch;
    const temp = path.join(dir, "big.part");
    await expect(
      downloadFile({ url: "https://cdn.test/big.mp4", headers: {}, temp, final: path.join(dir, "big.mkv"), probe: false, connections: 1, limitBytes: 2 * MB, fetchImpl }),
    ).rejects.toThrow(/larger than the 2 MB cap/);
    expect(await exists(temp)).toBe(false);
  });

  it("keeps the old final file when a new attempt fails", async () => {
    const final = path.join(dir, "movie.mkv");
    await writeFile(final, "old copy");
    const fetchImpl = vi.fn(async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    await expect(
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp: path.join(dir, "movie.part"), final, probe: false, connections: 1, retries: 0, fetchImpl }),
    ).rejects.toThrow(/connection refused|download failed/);
    expect(await readFile(final, "utf8")).toBe("old copy");
  });
});

/** A fake CDN that answers Range requests from a full buffer. */
function rangedServer(full: Buffer, onRange?: (range: string) => Response | null) {
  const calls: { range?: string }[] = [];
  const fetchImpl = mockFetch(async (_url, init) => {
    const range = (init?.headers as Record<string, string>)?.Range;
    calls.push({ range });
    if (range && onRange) {
      const custom = onRange(range);
      if (custom) return custom;
    }
    if (!range) return wholeBody(full);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) return wholeBody(full);
    const start = Number(m[1]);
    const end = Number(m[2]);
    const slice = full.subarray(start, end + 1);
    return wholeBody(slice, 206, { "content-range": `bytes ${start}-${end}/${full.length}` });
  });
  return { fetchImpl, calls };
}

describe("downloadFile, parallel segments", () => {
  it("splits into ranged segments, runs them together and merges them in order", async () => {
    const full = Buffer.from(Array.from({ length: 40 }, (_, i) => i));
    const { fetchImpl, calls } = rangedServer(full);
    const temp = path.join(dir, "movie.part");
    const final = path.join(dir, "movie.mkv");
    const progress: number[] = [];

    const result = await downloadFile({
      url: "https://cdn.test/v.mp4",
      headers: { Referer: "https://streamtape.com/e/x" },
      temp,
      final,
      probe: false,
      connections: 4,
      fetchImpl,
      onProgress: (p) => progress.push(p.bytes),
    });

    expect(result.connections).toBe(4);
    expect(result.bytes).toBe(40);
    expect(result.total).toBe(40);
    const ranges = calls.map((c) => c.range).filter(Boolean);
    expect(ranges).toContain("bytes=0-0"); // the probe that learns the total
    expect(ranges).toEqual(expect.arrayContaining(["bytes=0-9", "bytes=10-19", "bytes=20-29", "bytes=30-39"]));
    const saved = await readFile(final);
    expect(saved.equals(full)).toBe(true);
    expect(await exists(temp)).toBe(false);
    for (let i = 0; i < 4; i++) expect(await exists(`${temp}.part.${i}`)).toBe(false);
    expect(progress.at(-1)).toBe(40);
  });

  it("resumes one dropped segment from its own offset", async () => {
    const full = Buffer.from(Array.from({ length: 40 }, (_, i) => i + 100));
    let dropped = false;
    const { fetchImpl, calls } = rangedServer(full, (range) => {
      if (range !== "bytes=10-19" || dropped) return null;
      dropped = true;
      // Send 4 of the 10 bytes, then break the connection.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(full.subarray(10, 14)));
          setTimeout(() => controller.error(new Error("socket hang up")), 5);
        },
      });
      return new Response(stream, { status: 206, headers: { "content-range": "bytes 10-19/40" } });
    });

    const temp = path.join(dir, "movie.part");
    const final = path.join(dir, "movie.mkv");
    const result = await downloadFile({
      url: "https://cdn.test/v.mp4",
      headers: {},
      temp,
      final,
      probe: false,
      connections: 4,
      retries: 2,
      fetchImpl,
    });

    expect(calls.map((c) => c.range)).toContain("bytes=14-19");
    expect(result.bytes).toBe(40);
    expect((await readFile(final)).equals(full)).toBe(true);
  });

  it("falls back to one connection when the server ignores Range", async () => {
    const full = bytes(30, 5);
    const { fetchImpl, calls } = rangedServer(full, (range) => (range ? wholeBody(full) : null));
    const temp = path.join(dir, "movie.part");
    const final = path.join(dir, "movie.mkv");

    const result = await downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final, probe: false, connections: 8, fetchImpl });

    expect(result.connections).toBe(1);
    expect(result.notes.join(" ")).toMatch(/single connection/);
    expect(calls.filter((c) => c.range).length).toBe(1); // only the probe asked with a range
    expect((await readFile(final)).equals(full)).toBe(true);
  });

  it("cancels the other segments and cleans every temp file when one fails", async () => {
    const full = bytes(40, 3);
    const { fetchImpl } = rangedServer(full, (range) => {
      if (range.startsWith("bytes=30-")) return new Response("nope", { status: 500 });
      return null;
    });
    const temp = path.join(dir, "movie.part");
    const final = path.join(dir, "movie.mkv");

    await expect(
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final, probe: false, connections: 4, retries: 0, fetchImpl }),
    ).rejects.toThrow(/Segment 3 got HTTP 500/);

    expect(await exists(temp)).toBe(false);
    expect(await exists(final)).toBe(false);
    for (let i = 0; i < 4; i++) expect(await exists(`${temp}.part.${i}`)).toBe(false);
  });

  it("clamps the connection count to 1..16", async () => {
    expect(resolveConnections(99)).toBe(16);
    expect(resolveConnections(0)).toBe(1);
    expect(resolveConnections(-4)).toBe(1);
    expect(resolveConnections(3)).toBe(3);
    delete process.env.WEB_DL_CONNECTIONS;
    expect(resolveConnections()).toBe(8);

    const full = bytes(64, 1);
    const { fetchImpl } = rangedServer(full);
    const result = await downloadFile({
      url: "https://cdn.test/v.mp4",
      headers: {},
      temp: path.join(dir, "clamp.part"),
      final: path.join(dir, "clamp.mkv"),
      probe: false,
      connections: 99,
      fetchImpl,
    });
    expect(result.connections).toBe(16);
    expect(result.bytes).toBe(64);
  });
});

describe("downloadFile, restart from saved state", () => {
  it("continues each segment from its recorded offset instead of starting over", async () => {
    const full = Buffer.from(Array.from({ length: 40 }, (_, i) => i + 10));
    const { fetchImpl, calls } = rangedServer(full);
    const temp = path.join(dir, "job.part");
    // 5 of each segment's 10 bytes are already on disk (written by the run before the restart).
    for (let i = 0; i < 4; i++) {
      const start = i * 10;
      await writeFile(segmentFor(temp, i), full.subarray(start, start + 5));
    }
    const state = {
      version: 1 as const,
      jobId: "job",
      pageUrl: "https://streamtape.com/v/x",
      url: "https://cdn.test/v.mp4",
      total: 40,
      connections: 4,
      segments: [5, 5, 5, 5],
      temp,
      final: path.join(dir, "job.mkv"),
      headers: { Cookie: "[redacted]" },
      status: "running" as const,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    await writeState(stateFileFor(temp), state);

    const result = await downloadFile({
      url: "https://cdn.test/v.mp4",
      headers: {},
      temp,
      final: path.join(dir, "job.mkv"),
      probe: false,
      connections: 4,
      resume: state,
      fetchImpl,
    });

    expect(calls.map((c) => c.range)).toEqual(expect.arrayContaining(["bytes=5-9", "bytes=15-19", "bytes=25-29", "bytes=35-39"]));
    expect(calls.some((c) => c.range === "bytes=0-9")).toBe(false);
    expect(result.bytes).toBe(40);
    expect((await readFile(path.join(dir, "job.mkv"))).equals(full)).toBe(true);
    expect(await exists(stateFileFor(temp))).toBe(false);
  });

  it("starts the file again when the server total shrank", async () => {
    const small = bytes(30, 4);
    const { fetchImpl, calls } = rangedServer(small);
    const temp = path.join(dir, "changed.part");
    await writeFile(segmentFor(temp, 0), bytes(10, 1));
    const state = {
      version: 1 as const,
      jobId: "changed",
      url: "https://cdn.test/v.mp4",
      total: 40,
      connections: 4,
      segments: [10, 0, 0, 0],
      temp,
      final: path.join(dir, "changed.mkv"),
      headers: {},
      status: "running" as const,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    await writeState(stateFileFor(temp), state);

    const result = await downloadFile({
      url: "https://cdn.test/v.mp4",
      headers: {},
      temp,
      final: path.join(dir, "changed.mkv"),
      probe: false,
      connections: 4,
      resume: state,
      fetchImpl,
    });

    expect(result.notes.join(" ")).toMatch(/total changed .* restarting from zero/);
    expect(result.connections).toBe(1);
    expect(calls.some((c) => c.range && c.range !== "bytes=0-0")).toBe(false);
    expect(result.bytes).toBe(30);
    expect((await readFile(path.join(dir, "changed.mkv"))).equals(small)).toBe(true);
    expect(await exists(stateFileFor(temp))).toBe(false);
  });
});

/**
 * Resume from the state file: the stored signed URL is tried first, every segment continues at its own offset, and the
 * three restart cases are explicit (expired link, changed total, a server that answers 200).
 */
describe("downloadFile resume", () => {
  const seed = async (temp: string, total: number, counts: number[], url = "https://cdn.test/stored.mp4") => {
    const state = {
      version: 1 as const,
      jobId: path.basename(temp).replace(/\.part$/, ""),
      pageUrl: "https://streamtape.com/e/x",
      url,
      total,
      connections: counts.length,
      segments: counts,
      temp,
      final: temp.replace(/\.part$/, ".mkv"),
      headers: { Referer: "https://streamtape.com/" },
      status: "running" as const,
      createdAt: "2026-12-11T15:00:00.000Z",
      updatedAt: "2026-12-11T15:00:00.000Z",
    };
    await writeState(stateFileFor(temp), state);
    for (const [i, n] of counts.entries()) if (n > 0) await writeFile(segmentFor(temp, i), Buffer.alloc(n, i + 1));
    return state;
  };

  it("continues every segment at its offset on the stored URL, with no new URL asked for", async () => {
    const temp = path.join(dir, "resume.part");
    const total = 100;
    const counts = [10, 0, 5, 0];
    const state = await seed(temp, total, counts);
    const asked: { url: string; range: string }[] = [];
    const fetchImpl = mockFetch(async (url, init) => {
      const range = (init?.headers as Record<string, string>).Range;
      asked.push({ url, range });
      if (range === "bytes=0-0") return new Response(null, { status: 206, headers: { "content-range": `bytes 0-0/${total}` } });
      const m = /bytes=(\d+)-(\d+)/.exec(range)!;
      const from = Number(m[1]);
      const to = Math.min(Number(m[2]), total - 1);
      const body = Buffer.alloc(to - from + 1, 9);
      return new Response(new Uint8Array(body), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${total}` } });
    });

    const result = await downloadFile({
      url: "https://cdn.test/fresh.mp4",
      headers: { Referer: "https://streamtape.com/", Cookie: "sid=new" },
      temp,
      final: temp.replace(/\.part$/, ".mkv"),
      connections: 4,
      probe: false,
      resume: state,
      fetchImpl,
    });

    expect(result.bytes).toBe(total);
    expect(asked.every((a) => a.url === "https://cdn.test/stored.mp4")).toBe(true);
    expect(asked.some((a) => a.range === "bytes=0-0")).toBe(true);
    expect(asked.some((a) => a.range.startsWith("bytes=10-24"))).toBe(true);
    expect(asked.some((a) => a.range.startsWith("bytes=25-49"))).toBe(true);
    expect(asked.some((a) => a.range.startsWith("bytes=55-74"))).toBe(true);
    expect((await readFile(temp.replace(/\.part$/, ".mkv"))).length).toBe(total);
  });

  it("stops with expired-url when the stored link answers 410, and keeps the segments", async () => {
    const temp = path.join(dir, "expired.part");
    const state = await seed(temp, 100, [10, 10, 10, 10]);
    const fetchImpl = mockFetch(async () => new Response("gone", { status: 410 }));
    await expect(
      downloadFile({ url: "https://cdn.test/stored.mp4", headers: {}, temp, final: temp.replace(/\.part$/, ".mkv"), connections: 4, probe: false, resume: state, fetchImpl }),
    ).rejects.toMatchObject({ code: "expired-url" });
    expect(await exists(segmentFor(temp, 0))).toBe(true);
    expect(await exists(stateFileFor(temp))).toBe(true);
  });

  it("restarts from zero when the server total changed", async () => {
    const temp = path.join(dir, "changed.part");
    const state = await seed(temp, 100, [10, 10, 10, 10]);
    const asked: string[] = [];
    const fetchImpl = mockFetch(async (_url, init) => {
      const range = (init?.headers as Record<string, string>).Range as string | undefined;
      if (!range) return new Response(new Uint8Array(50), { status: 200, headers: { "content-length": "50" } });
      asked.push(range);
      if (range === "bytes=0-0") return new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/50" } });
      const m = /bytes=(\d+)-(\d*)/.exec(range)!;
      const from = Number(m[1]);
      const to = m[2] ? Number(m[2]) : 49;
      return new Response(new Uint8Array(to - from + 1), { status: 206, headers: { "content-range": `bytes ${from}-${to}/50` } });
    });
    const result = await downloadFile({
      url: "https://cdn.test/stored.mp4",
      headers: {},
      temp,
      final: temp.replace(/\.part$/, ".mkv"),
      connections: 4,
      probe: false,
      resume: state,
      fetchImpl,
    });
    expect(result.bytes).toBe(50);
    expect(asked[0]).toBe("bytes=0-0");
    expect(result.total).toBe(50);
    expect((await readFile(temp.replace(/\.part$/, ".mkv"))).length).toBe(50);
  });

  it("restarts from zero when the server answers 200 to a nonzero offset", async () => {
    const temp = path.join(dir, "norange.part");
    const total = 20;
    const state = await seed(temp, total, [total], "https://cdn.test/stored.mp4");
    await writeFile(temp, Buffer.alloc(7));
    let calls = 0;
    const fetchImpl = mockFetch(async () => {
      calls += 1;
      return new Response(new Uint8Array(Buffer.alloc(total - (calls > 1 ? 7 : 0))), { status: 200 });
    });
    const result = await downloadFile({
      url: "https://cdn.test/stored.mp4",
      headers: {},
      temp,
      final: temp.replace(/\.part$/, ".mkv"),
      connections: 1,
      probe: false,
      resume: state,
      fetchImpl,
    });
    expect(result.bytes).toBe(total);
  });
});
