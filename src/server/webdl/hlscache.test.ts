/**
 * On-demand HLS cache against a local HTTP server: the entry playlist and first segment are prefetched, playlists are
 * rewritten to local proxy URLs, a seek fetches only the segment it asks for, and the idle sweep deletes the folder.
 */
import { createServer, type Server } from "node:http";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getHlsCache,
  hlsCacheBytes,
  retargetHlsCache,
  serveHlsPlaylist,
  serveHlsResource,
  startHlsCache,
  stopHlsCache,
  sweepIdleHls,
} from "./hlscache";

const SEG = [Buffer.from("segment-zero-".repeat(64)), Buffer.from("segment-one-".repeat(64)), Buffer.from("segment-two-".repeat(64)), Buffer.from("segment-three-".repeat(64))];
const MEDIA = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:0",
  ...SEG.flatMap((_, i) => ["#EXTINF:4.0,", `seg${i}.ts`]),
  "#EXT-X-ENDLIST",
  "",
].join("\n");
const MASTER = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720",
  "media.m3u8",
  "",
].join("\n");

let server: Server;
let base = "";
const requests: string[] = [];
const seenHeaders: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(pathname);
    seenHeaders.push(String(req.headers.referer ?? ""));
    if (pathname === "/master.m3u8") {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(MASTER);
      return;
    }
    if (pathname === "/media.m3u8") {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(MEDIA);
      return;
    }
    const m = /^\/seg(\d)\.ts$/.exec(pathname);
    if (m) {
      res.writeHead(200, { "content-type": "video/mp2t", "content-length": String(SEG[Number(m[1])].length) });
      res.end(SEG[Number(m[1])]);
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let root = "";
beforeEach(async () => {
  requests.length = 0;
  seenHeaders.length = 0;
  root = await mkdtemp(path.join(tmpdir(), "hlscache-"));
});
afterEach(async () => {
  await stopHlsCache("s1");
  await stopHlsCache("s2");
  await rm(root, { recursive: true, force: true });
});

const tokensOf = (playlist: string): string[] =>
  playlist
    .split("\n")
    .map((line) => /[?&]u=([^"'\s]+)/.exec(line)?.[1])
    .filter((t): t is string => !!t)
    .map((t) => decodeURIComponent(t));

describe("on-demand HLS cache", () => {
  it("prefetches the entry playlist, the first variant and the first segment only", async () => {
    const s = await startHlsCache({ id: "s1", root, url: `${base}/master.m3u8`, headers: { Referer: "https://embed.vidrift.net/" } });
    expect(requests).toEqual(["/master.m3u8", "/media.m3u8", "/seg0.ts"]);
    expect(seenHeaders.every((h) => h === "https://embed.vidrift.net/")).toBe(true);
    expect(s.prefetched).toEqual([`${base}/seg0.ts`]);
    expect(hlsCacheBytes("s1")).toBe(SEG[0].length);
    expect(getHlsCache("s1")).toBe(s);
  });

  it("rewrites playlists to local URLs and serves cached segments without another host request", async () => {
    await startHlsCache({ id: "s1", root, url: `${base}/master.m3u8` });
    requests.length = 0;

    const master = await serveHlsPlaylist("s1");
    expect(master.status).toBe(200);
    expect(master.headers["content-type"]).toContain("mpegurl");
    expect(String(master.body)).toContain(`/api/ondemand/web/s1/hls?u=`);
    expect(String(master.body)).not.toContain("media.m3u8");
    expect(requests).toEqual([]);

    const variantToken = tokensOf(String(master.body))[0];
    const media = await serveHlsResource("s1", variantToken, null);
    expect(String(media.body)).toContain("#EXT-X-ENDLIST");
    expect(String(media.body)).toContain("/api/ondemand/web/s1/hls?u=");
    expect(requests).toEqual([]);

    const seg0Token = tokensOf(String(media.body))[0];
    const seg0 = await serveHlsResource("s1", seg0Token, null);
    expect(Buffer.isBuffer(seg0.body)).toBe(true);
    expect((seg0.body as Buffer).equals(SEG[0])).toBe(true);
    expect(requests).toEqual([]);
  });

  it("a seek fetches only the segment it asks for, then serves it from cache", async () => {
    await startHlsCache({ id: "s1", root, url: `${base}/master.m3u8` });
    const master = await serveHlsPlaylist("s1");
    const media = await serveHlsResource("s1", tokensOf(String(master.body))[0], null);
    const seg2Token = tokensOf(String(media.body))[2];
    requests.length = 0;

    const first = await serveHlsResource("s1", seg2Token, null);
    expect((first.body as Buffer).equals(SEG[2])).toBe(true);
    expect(requests).toEqual(["/seg2.ts"]);

    const again = await serveHlsResource("s1", seg2Token, null);
    expect((again.body as Buffer).equals(SEG[2])).toBe(true);
    expect(requests).toEqual(["/seg2.ts"]);
    expect(requests.some((r) => r === "/seg1.ts" || r === "/seg3.ts")).toBe(false);
  });

  it("supports a byte range on a cached segment", async () => {
    await startHlsCache({ id: "s1", root, url: `${base}/master.m3u8` });
    const master = await serveHlsPlaylist("s1");
    const media = await serveHlsResource("s1", tokensOf(String(master.body))[0], null);
    const seg0Token = tokensOf(String(media.body))[0];
    const out = await serveHlsResource("s1", seg0Token, "bytes=0-9");
    expect(out.status).toBe(206);
    expect(out.headers["content-range"]).toBe(`bytes 0-9/${SEG[0].length}`);
    expect((out.body as Buffer).equals(SEG[0].subarray(0, 10))).toBe(true);
  });

  it("clears the cache folder after the idle limit", async () => {
    await startHlsCache({ id: "s1", root, url: `${base}/master.m3u8` });
    const dir = path.join(root, "s1");
    await access(dir);
    const removed = await sweepIdleHls(undefined, Date.now() + 11 * 60_000);
    expect(removed).toContain("s1");
    expect(getHlsCache("s1")).toBeUndefined();
    await expect(access(dir)).rejects.toThrow();
  });

  it("retarget keeps cached segments and fetches fresh playlist URLs after a link refresh", async () => {
    await startHlsCache({ id: "s1", root, url: `${base}/master.m3u8` });
    expect(retargetHlsCache("s1", `${base}/master.m3u8?fresh=1`, { Referer: "https://new.example/" })).toBe(true);
    requests.length = 0;
    seenHeaders.length = 0;
    await serveHlsPlaylist("s1");
    expect(requests[0]).toBe("/master.m3u8");
    expect(seenHeaders[0]).toBe("https://new.example/");
    expect(hlsCacheBytes("s1")).toBe(SEG[0].length);
  });

  it("creates missing temp/streams parents on every play and keeps the shared root after idle", async () => {
    const top = await mkdtemp(path.join(tmpdir(), "hlscache-nested-"));
    const nested = path.join(top, "downloads", "temp", "streams");
    try {
      const s = await startHlsCache({ id: "s1", root: nested, url: `${base}/master.m3u8` });
      expect(s.dir).toBe(path.join(nested, "s1"));
      expect((await readdir(path.join(nested, "s1"))).length).toBeGreaterThan(0);
      await access(path.join(top, "downloads", "temp"));
      await stopHlsCache("s1");
      // Only the session folder goes: the shared root and its parents stay.
      await access(nested);
      await access(path.join(top, "downloads", "temp"));
      expect(await readdir(nested)).toEqual([]);
      // Play again: the session folder is recreated under the same root, then the idle sweep keeps the root.
      await startHlsCache({ id: "s2", root: nested, url: `${base}/master.m3u8` });
      expect((await readdir(path.join(nested, "s2"))).length).toBeGreaterThan(0);
      await sweepIdleHls(new Map([[ "s2", getHlsCache("s2")! ]]), Date.now() + 11 * 60_000);
      await access(nested);
      await access(path.join(top, "downloads", "temp"));
    } finally {
      await stopHlsCache("s1");
      await stopHlsCache("s2");
      await rm(top, { recursive: true, force: true });
    }
  });

  it("tells the owner what to check when the HLS cache folder cannot be created", async () => {
    const top = await mkdtemp(path.join(tmpdir(), "hlscache-bad-"));
    try {
      const blocker = path.join(top, "not-a-folder");
      await writeFile(blocker, "x");
      const badRoot = path.join(blocker, "downloads", "temp", "streams");
      await expect(startHlsCache({ id: "s1", root: badRoot, url: `${base}/master.m3u8` })).rejects.toThrow(
        /Cannot create the on-demand cache folder/i,
      );
      await expect(startHlsCache({ id: "s1", root: badRoot, url: `${base}/master.m3u8` })).rejects.toThrow(badRoot);
      await expect(startHlsCache({ id: "s1", root: badRoot, url: `${base}/master.m3u8` })).rejects.toThrow(
        /missing or is not a folder/i,
      );
      expect(getHlsCache("s1")).toBeUndefined();
    } finally {
      await rm(top, { recursive: true, force: true });
    }
  });
});
