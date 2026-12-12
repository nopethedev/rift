/**
 * On-demand web playback: a pause resumes at the byte it stopped at, a seek starts at the byte it asked for, and the
 * host link is resolved again only when its five minutes are over or the host refused it. A local HTTP server plays the
 * host: real 206 answers, a request log, real bytes. No browser and no database.
 */
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openWebStream, startWebStream, destroyWebStream, getWebStream, type WebStreamDeps } from "./webstream";
import type { ResolvedStream } from "./webdl/types";

const MB = 1024 * 1024;
const SIZE = 5 * MB;
const FILE = Buffer.alloc(SIZE);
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
    const m = /bytes=(\d+)-(.*)$/.exec(range)!;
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

const stream = (): ResolvedStream => ({
  host: "streamtape",
  pageUrl: "https://streamtape.com/e/abc123",
  kind: "mp4",
  url: base,
  variants: [],
  headers: { Referer: "https://streamtape.com/" },
  notes: [],
});

let root = "";
let sid = "";
let clock = 1_700_000_000_000;
let resolved: Array<{ pageUrl: string; at: number }> = [];
const deps = (): WebStreamDeps => ({
  resolve: async (pageUrl: string) => {
    resolved.push({ pageUrl, at: clock });
    return { stream: stream() };
  },
  cacheRoot: async () => root,
  now: () => clock,
});

beforeEach(async () => {
  requests.length = 0;
  resolved = [];
  clock = 1_700_000_000_000;
  root = await mkdtemp(path.join(tmpdir(), "webstream-"));
});

afterEach(async () => {
  if (sid) destroyWebStream(sid);
  sid = "";
  await rm(root, { recursive: true, force: true });
});

/** Start a session and wait until the page is resolved and the first bytes are prefetched. */
async function ready(): Promise<string> {
  sid = startWebStream({ pageUrl: "https://streamtape.com/e/abc123", ownerId: "u1" }, deps()).id;
  const deadline = Date.now() + 8000;
  for (;;) {
    if (getWebStream(sid).status !== "resolving") break;
    if (Date.now() > deadline) throw new Error("the session did not resolve");
    await new Promise((r) => setTimeout(r, 10));
  }
  if (getWebStream(sid).status !== "ready") throw new Error(getWebStream(sid).error ?? "not ready");
  return sid;
}

const bodyOf = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
};

const headers = (res: Response) => ({
  status: res.status,
  range: res.headers.get("content-range") ?? "",
  length: res.headers.get("content-length") ?? "",
});

describe("on-demand web playback", () => {
  it("a pause then play keeps the offset: the next request starts where the player stopped, not at byte 0", async () => {
    const id = await ready();
    // The player plays the first chunk (4 MB, the prefetch size) and pauses.
    const first = await openWebStream(id, "bytes=0-");
    expect(first.status).toBe(206);
    expect(first.headers.get("content-range")).toBe(`bytes 0-${4 * MB - 1}/${SIZE}`);
    await bodyOf(first.body!);
    expect(resolved).toHaveLength(1);
    const afterStart = requests.length;

    // Play again with no Range header, the way a paused player asks again.
    const second = await openWebStream(id, null);
    expect(second.status).toBe(206);
    // It continues at the byte after the last one sent, not at 0.
    expect(second.headers.get("content-range")).toBe(`bytes ${4 * MB}-${SIZE - 1}/${SIZE}`);
    const body = await bodyOf(second.body!);
    expect(body.length).toBe(SIZE - 4 * MB);
    expect(body[0]).toBe(FILE[4 * MB]);
    // Byte 0 is only asked for when the session starts (one size probe and the prefetch). The pause and the play never
    // ask for it again, and the host link is not resolved a second time.
    expect(requests.slice(0, afterStart).filter((r) => r.startsWith("bytes=0-")).length).toBeGreaterThan(0);
    expect(requests.slice(afterStart).some((r) => r.startsWith("bytes=0-"))).toBe(false);
    expect(requests.slice(afterStart).every((r) => r.startsWith(`bytes=${4 * MB}-`))).toBe(true);
    expect(resolved).toHaveLength(1);
  });

  it("resume after the link cache expired resolves the host link once and still keeps the offset", async () => {
    const id = await ready();
    const first = await openWebStream(id, "bytes=0-");
    await bodyOf(first.body!);
    expect(resolved).toHaveLength(1);

    // Five minutes later the link cache is gone: the URL in the session is not trusted any more.
    clock += 5 * 60_000;
    requests.length = 0;
    const second = await openWebStream(id, null);

    expect(resolved).toHaveLength(2); // exactly one more resolve
    expect(resolved[1].pageUrl).toBe("https://streamtape.com/e/abc123");
    // The resume still starts at the byte the player stopped at.
    expect(headers(second).range).toBe(`bytes ${4 * MB}-${SIZE - 1}/${SIZE}`);
    expect(requests.some((r) => r.startsWith("bytes=0-"))).toBe(false);
    const body = await bodyOf(second.body!);
    expect(body[0]).toBe(FILE[4 * MB]);
  });

  it("a seek to a far offset asks the host for that offset, never for byte 0", async () => {
    const id = await ready();
    requests.length = 0;
    const far = 3 * MB;
    const res = await openWebStream(id, `bytes=${far}-`);

    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${far}-${SIZE - 1}/${SIZE}`);
    const body = await bodyOf(res.body!);
    expect(body.length).toBe(SIZE - far);
    expect(body[0]).toBe(FILE[far]);
    // Only the bytes the cache does not have are fetched, and they start at the seek offset, not at 0.
    expect(requests).toEqual([`bytes=${4 * MB}-${SIZE - 1}`]);
    expect(requests.some((r) => r.startsWith("bytes=0-"))).toBe(false);
    expect(resolved).toHaveLength(1); // inside the five minutes: no resolve
  });

  it("a request without a stored offset still starts at byte 0", async () => {
    const id = await ready();
    const res = await openWebStream(id, "bytes=0-");
    expect(res.headers.get("content-range")).toBe(`bytes 0-${4 * MB - 1}/${SIZE}`);
    await bodyOf(res.body!);
  });

  it("rejects a multi-range request instead of restarting at 0", async () => {
    const id = await ready();
    await expect(openWebStream(id, "bytes=0-10,20-30")).rejects.toThrow(/single byte range/);
  });
});
