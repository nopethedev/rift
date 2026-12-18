/**
 * VidRift HLS through the on-demand web pipeline, against a local HTTP server: the start prefetch fetches only the
 * first segment, the player gets a rewritten playlist, a seek fetches only the target segment, and the source priority
 * tries candidate pages in order.
 */
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { destroyWebStream, getWebStream, openWebHlsResource, openWebStream, startWebStream, type WebStreamDeps } from "./webstream";
import { getHlsCache, sweepIdleHls } from "./webdl/hlscache";
import type { ResolvedStream } from "./webdl/types";

const SEG = [Buffer.from("zero-".repeat(128)), Buffer.from("one-".repeat(128)), Buffer.from("two-".repeat(128)), Buffer.from("three-".repeat(128))];
const MEDIA = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:0",
  ...SEG.flatMap((_, i) => ["#EXTINF:4.0,", `seg${i}.ts`]),
  "#EXT-X-ENDLIST",
  "",
].join("\n");
const MASTER = ["#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720", "media.m3u8", ""].join("\n");

let server: Server;
let base = "";
const requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(pathname);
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
let sid = "";
let clock = 1_700_000_000_000;
let resolved: string[] = [];

const hlsStream = (pageUrl: string): ResolvedStream => ({
  host: "vidrift",
  pageUrl,
  kind: "hls",
  url: `${base}/media.m3u8`,
  masterUrl: `${base}/master.m3u8`,
  variants: [],
  headers: { Referer: "https://embed.vidrift.net/" },
  durationSec: 16,
  notes: [],
});

const deps = (resolve?: (pageUrl: string) => Promise<{ stream: ResolvedStream }>): WebStreamDeps => ({
  resolve:
    resolve ??
    (async (pageUrl: string) => {
      resolved.push(pageUrl);
      return { stream: hlsStream(pageUrl) };
    }),
  cacheRoot: async () => root,
  now: () => clock,
});

beforeEach(async () => {
  requests.length = 0;
  resolved = [];
  clock = 1_700_000_000_000;
  root = await mkdtemp(path.join(tmpdir(), "webstream-hls-"));
});

afterEach(async () => {
  if (sid) destroyWebStream(sid);
  sid = "";
  await rm(root, { recursive: true, force: true });
});

async function ready(input: Parameters<typeof startWebStream>[0], d: WebStreamDeps = deps()): Promise<string> {
  sid = startWebStream(input, d).id;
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

const tokensOf = (playlist: string): string[] =>
  playlist
    .split("\n")
    .map((line) => /[?&]u=([^"'\s]+)/.exec(line)?.[1])
    .filter((t): t is string => !!t)
    .map((t) => decodeURIComponent(t));

describe("VidRift HLS on-demand streaming", () => {
  it("prefetches the start, serves the rewritten playlist, and seeks by fetching only the target segment", async () => {
    const id = await ready({ pageUrl: "https://embed.vidrift.net/embed/movie/438631", ownerId: "u1" });
    expect(requests).toEqual(["/master.m3u8", "/media.m3u8", "/seg0.ts"]);
    const view = getWebStream(id);
    expect(view.contentType).toContain("mpegurl");
    expect(view.durationSec).toBe(16);
    expect(view.host).toBe("vidrift");

    requests.length = 0;
    const playlist = await openWebStream(id, null);
    expect(playlist.status).toBe(200);
    expect(playlist.headers.get("content-type")).toContain("mpegurl");
    const text = await playlist.text();
    expect(text).toContain(`/api/ondemand/web/${id}/hls?u=`);
    expect(requests).toEqual([]);

    const mediaToken = tokensOf(text)[0];
    const media = await openWebHlsResource(id, mediaToken, null);
    const mediaText = await media.text();
    const seg0Token = tokensOf(mediaText)[0];
    const seg2Token = tokensOf(mediaText)[2];

    const first = await openWebHlsResource(id, seg0Token, null);
    expect(Buffer.from(await first.arrayBuffer()).equals(SEG[0])).toBe(true);
    expect(requests).toEqual([]);

    const seek = await openWebHlsResource(id, seg2Token, null);
    expect(seek.status).toBe(200);
    expect(Buffer.from(await seek.arrayBuffer()).equals(SEG[2])).toBe(true);
    expect(requests).toEqual(["/seg2.ts"]);

    const again = await openWebHlsResource(id, seg2Token, null);
    expect(Buffer.from(await again.arrayBuffer()).equals(SEG[2])).toBe(true);
    expect(requests).toEqual(["/seg2.ts"]);
  });

  it("clears the HLS cache after idle", async () => {
    const id = await ready({ pageUrl: "https://embed.vidrift.net/embed/movie/438631", ownerId: "u1" });
    expect(getHlsCache(id)).toBeDefined();
    const removed = await sweepIdleHls(undefined, Date.now() + 11 * 60_000);
    expect(removed).toContain(id);
    expect(getHlsCache(id)).toBeUndefined();
  });
});

describe("on-demand source priority", () => {
  it("tries candidate pages in order and uses the first one that works", async () => {
    const calls: string[] = [];
    const d = deps(async (pageUrl) => {
      calls.push(pageUrl);
      if (pageUrl.includes("vidrift")) throw new Error("first source failed");
      return { stream: hlsStream(pageUrl) };
    });
    const id = await ready(
      { pageUrls: ["https://embed.vidrift.net/embed/movie/1", "https://voe.sx/e/fallback"], ownerId: "u1" },
      d,
    );
    expect(calls).toEqual(["https://embed.vidrift.net/embed/movie/1", "https://voe.sx/e/fallback"]);
    expect(getWebStream(id).pageUrl).toBe("https://voe.sx/e/fallback");
    expect(getWebStream(id).status).toBe("ready");
  });

  it("never tries the next source when the first one works", async () => {
    const calls: string[] = [];
    const d = deps(async (pageUrl) => {
      calls.push(pageUrl);
      return { stream: hlsStream(pageUrl) };
    });
    await ready(
      { pageUrls: ["https://embed.vidrift.net/embed/movie/1", "https://voe.sx/e/fallback"], ownerId: "u1" },
      d,
    );
    expect(calls).toEqual(["https://embed.vidrift.net/embed/movie/1"]);
  });

  it("does not ask the next source until the first one fails", async () => {
    const pulled: string[] = [];
    async function* candidates() {
      pulled.push("first");
      yield "https://embed.vidrift.net/embed/movie/1";
      pulled.push("second");
      yield "https://voe.sx/e/fallback";
    }
    const d = deps(async (pageUrl) => {
      if (pageUrl.includes("vidrift")) throw new Error("first failed");
      return { stream: hlsStream(pageUrl) };
    });
    const id = await ready({ candidates, ownerId: "u1" }, d);
    expect(pulled).toEqual(["first", "second"]);
    expect(getWebStream(id).pageUrl).toBe("https://voe.sx/e/fallback");
  });

  it("stops at the first working source without pulling the next candidate", async () => {
    const pulled: string[] = [];
    async function* candidates() {
      pulled.push("first");
      yield "https://embed.vidrift.net/embed/movie/1";
      pulled.push("second");
      yield "https://voe.sx/e/fallback";
    }
    const d = deps(async (pageUrl) => ({ stream: hlsStream(pageUrl) }));
    const id = await ready({ candidates, ownerId: "u1" }, d);
    expect(pulled).toEqual(["first"]);
    expect(getWebStream(id).pageUrl).toBe("https://embed.vidrift.net/embed/movie/1");
  });

  it("reports the last source error when every candidate fails", async () => {
    const d = deps(async (pageUrl) => {
      throw new Error(pageUrl.includes("vidrift") ? "first failed" : "second failed");
    });
    sid = startWebStream(
      { pageUrls: ["https://embed.vidrift.net/embed/movie/1", "https://voe.sx/e/fallback"], ownerId: "u1" },
      d,
    ).id;
    const deadline = Date.now() + 8000;
    while (getWebStream(sid).status === "resolving" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(getWebStream(sid).status).toBe("error");
    expect(getWebStream(sid).error).toContain("second failed");
  });
});
