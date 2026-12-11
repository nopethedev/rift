/**
 * The last mile, offline: resume with Range, a server that ignores Range, byte-count verification, cleanup on failure
 * and cancel, and the temp file going away after the move. ffprobe is off (`probe: false`): these tests are about bytes.
 */
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "./transfer";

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
    const result = await downloadFile({ url, headers: {}, temp, final, probe: false, fetchImpl });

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

    await expect(downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final, probe: false, retries: 1, fetchImpl })).rejects.toThrow(
      /stopped at 20 of 100 byte\(s\) after 2 request\(s\)/,
    );
    expect(await exists(temp)).toBe(false);
    expect(await exists(final)).toBe(false);
  });

  it("fails on a size mismatch and says how many bytes arrived", async () => {
    const fetchImpl = vi.fn(async () => wholeBody(bytes(10), 200, { "content-length": "50" })) as unknown as typeof fetch;
    const temp = path.join(dir, "movie.part");
    await expect(
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final: path.join(dir, "m.mkv"), probe: false, retries: 0, fetchImpl }),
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
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp, final: path.join(dir, "m.mkv"), probe: false, retries: 2, fetchImpl, signal: abort.signal }),
    ).rejects.toThrow(/cancelled/i);
    expect(await exists(temp)).toBe(false);
  });

  it("stops at the size cap and removes what it wrote", async () => {
    const fetchImpl = vi.fn(async () => wholeBody(bytes(5 * MB))) as unknown as typeof fetch;
    const temp = path.join(dir, "big.part");
    await expect(
      downloadFile({ url: "https://cdn.test/big.mp4", headers: {}, temp, final: path.join(dir, "big.mkv"), probe: false, limitBytes: 2 * MB, fetchImpl }),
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
      downloadFile({ url: "https://cdn.test/v.mp4", headers: {}, temp: path.join(dir, "movie.part"), final, probe: false, retries: 0, fetchImpl }),
    ).rejects.toThrow(/connection refused|download failed/);
    expect(await readFile(final, "utf8")).toBe("old copy");
  });
});
