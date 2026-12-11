/**
 * The on-demand web cache, against a local HTTP server that behaves like the host: 206 with Content-Range, a request log,
 * and real bytes. No browser, no database.
 */
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootSweep,
  getCache,
  serveCacheRange,
  startCache,
  stopCache,
  sweepIdle,
  touchCache,
  waitCacheIdle,
  type CacheSession,
} from "./streamcache";

const MB = 1024 * 1024;
const FILE = Buffer.alloc(2 * MB);
for (let i = 0; i < FILE.length; i++) FILE[i] = i % 251;

let server: Server;
let base = "";
const requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const range = req.headers.range;
    requests.push(range ?? "(none)");
    if (!range) {
      res.writeHead(200, { "content-length": String(FILE.length), "content-type": "video/mp4" });
      res.end(FILE);
      return;
    }
    const m = /bytes=(\d+)-(\d*)/.exec(range)!;
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), FILE.length - 1) : FILE.length - 1;
    const body = FILE.subarray(start, end + 1);
    res.writeHead(206, {
      "content-type": "video/mp4",
      "content-length": String(body.length),
      "content-range": `bytes ${start}-${end}/${FILE.length}`,
    });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/movie.mp4`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let root = "";
beforeEach(async () => {
  requests.length = 0;
  root = await mkdtemp(path.join(tmpdir(), "webcache-"));
});
afterEach(async () => {
  for (const id of ["s1", "s2", "s3"]) await stopCache(id);
  await rm(root, { recursive: true, force: true });
});

const start = (id: string, over: Partial<Parameters<typeof startCache>[0]> = {}) =>
  startCache({ id, root, url: base, total: FILE.length, prefetch: 64 * 1024, ...over });

/** Does a `bytes=start-end` request touch [from, to]? */
const overlaps = (header: string, from: number, to: number): boolean => {
  const m = /bytes=(\d+)-(\d*)/.exec(header);
  if (!m) return false;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : Number.POSITIVE_INFINITY;
  return start <= to && end >= from;
};

/** Does a `bytes=start-end` request cover the whole [from, to]? */
const covers = (header: string, from: number, to: number): boolean => {
  const m = /bytes=(\d+)-(\d*)/.exec(header);
  if (!m) return false;
  return Number(m[1]) <= from && (m[2] ? Number(m[2]) : Number.POSITIVE_INFINITY) >= to;
};

const bodyOf = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
};

describe("stream cache", () => {
  it("prefetches the first bytes on start", async () => {
    const s = await start("s1");
    expect(s.bytes).toBe(64 * 1024);
    expect(requests).toEqual([`bytes=0-${64 * 1024 - 1}`]);
  });

  it("serves the first playback bytes from the cache, with no new host request", async () => {
    await start("s1");
    // Mark, do not clear: a background fetch from the prefetch may still land, and it is not what we assert on.
    const mark = requests.length;
    const out = await serveCacheRange("s1", 0, 32 * 1024 - 1);
    await waitCacheIdle("s1");
    const overlapping = requests.slice(mark).filter((r) => overlaps(r, 0, 32 * 1024 - 1));
    expect(overlapping).toEqual([]);
    expect(out.status).toBe(206);
    expect(out.headers["content-range"]).toBe(`bytes 0-${32 * 1024 - 1}/${FILE.length}`);
    expect(out.headers["accept-ranges"]).toBe("bytes");
    const body = await bodyOf(out.body);
    expect(body.length).toBe(32 * 1024);
    expect(body.equals(FILE.subarray(0, 32 * 1024))).toBe(true);
  });

  it("fetches only the asked range for a seek to the middle", async () => {
    await start("s1");
    requests.length = 0;
    const startByte = 900_000;
    const endByte = startByte + 1000;
    const mark = requests.length;
    const out = await serveCacheRange("s1", startByte, endByte);
    await waitCacheIdle("s1");
    // The asked range is fetched once; a later background extend may fetch after it, never over it.
    const asked = requests.slice(mark).filter((r) => overlaps(r, startByte, endByte));
    expect(asked).toEqual([`bytes=${startByte}-${endByte}`]);
    const refetched = requests.slice(mark).filter((r) => covers(r, startByte, endByte));
    expect(refetched).toEqual([`bytes=${startByte}-${endByte}`]);
    const body = await bodyOf(out.body);
    expect(body.equals(FILE.subarray(startByte, endByte + 1))).toBe(true);
  });

  it("extends the cache forward in the background after sequential playback", async () => {
    const s = await start("s1");
    const before = s.ranges.length;
    await serveCacheRange("s1", 60 * 1024, 64 * 1024 - 1); // the player reached the cached end
    await waitCacheIdle("s1"); // wait on the actual condition, never on a fixed sleep
    const after = getCache("s1");
    expect(after!.ranges.length).toBeGreaterThan(before);
    expect(Math.max(...after!.ranges.map((r) => r.end))).toBeGreaterThan(64 * 1024);
  });

  it("trims the oldest range when the cap is reached and keeps the one being played", async () => {
    const s = await start("s1", { prefetch: 64 * 1024, cap: 150 * 1024 });
    await serveCacheRange("s1", 300_000, 300_000 + 64 * 1024);
    await serveCacheRange("s1", 600_000, 600_000 + 64 * 1024);
    const now = getCache("s1")!;
    expect(now.ranges.some((r) => r.start === 0)).toBe(false);
    expect(now.ranges.some((r) => r.start === 600_000)).toBe(true);
    expect(now.bytes).toBeLessThanOrEqual(150 * 1024);
    expect(s.capBytes).toBe(150 * 1024);
  });

  it("deletes the cache of an idle session with the log line", async () => {
    await start("s1", { idle: 600_000 });
    const dir = path.join(root, "s1");
    expect((await readdir(dir)).length).toBeGreaterThan(0);
    const logs: string[] = [];
    const spy = (m: string) => logs.push(m);
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      spy(a.join(" "));
      orig(...a);
    };
    try {
      const removed = await sweepIdle(undefined, Date.now() + 600_001);
      expect(removed).toEqual(["s1"]);
    } finally {
      console.log = orig;
    }
    await expect(readdir(dir)).rejects.toThrow();
    expect(logs.some((l) => /idle 600 s: cache deleted/.test(l))).toBe(true);
  });

  it("a heartbeat keeps the session alive past its idle limit", async () => {
    const s = await start("s1", { idle: 600_000 });
    s.lastSeen = Date.now();
    touchCache("s1");
    const now = s.lastSeen + 599_000;
    const removed = await sweepIdle(undefined, now);
    expect(removed).toEqual([]);
    expect(getCache("s1")).toBeTruthy();
  });

  it("the boot sweep deletes an old cache folder and keeps a fresh one", async () => {
    await start("s1");
    await start("s2");
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path.join(root, "s1"), old, old);
    const removed = await bootSweep(root, 600_000);
    expect(removed).toEqual(["s1"]);
    expect((await readdir(root)).sort()).toEqual(["s2"]);
  });

  it("leaves nothing on disk after stop (cancel)", async () => {
    const s = await start("s3");
    expect(s.bytes).toBeGreaterThan(0);
    await stopCache("s3", "cancelled");
    expect(getCache("s3")).toBeUndefined();
    await expect(readdir(path.join(root, "s3"))).rejects.toThrow();
    expect((await readdir(root)).length).toBe(0);
  });

  it("parses ranges and reports no gaps once cached", async () => {
    const { gapsFor, parseRange } = await import("./streamcache");
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99, open: false });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999, open: true });
    expect(parseRange("bytes=0-99,200-299", 1000)).toBeNull();
    const ranges = [{ start: 0, end: 99, bytes: 100, at: 1 }];
    expect(gapsFor(ranges, 0, 99)).toEqual([]);
    expect(gapsFor(ranges, 0, 149)).toEqual([{ start: 100, end: 149 }]);
    expect(gapsFor(ranges, 50, 149)).toEqual([{ start: 100, end: 149 }]);
  });
});
