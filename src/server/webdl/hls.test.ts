/**
 * HLS VOD through downloadHls, against a real local HTTP server: the playlist is read, each segment fetched (and resumed
 * inside its own file with Range after a drop), the segments are joined in playlist order, and a fake remux stands in for
 * FFmpeg so the test has no media dependency. No DB, no Camoufox.
 */
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { downloadHls, cleanHlsTemp } from "./hls";
import { stateFileFor, writeState, readState } from "./resume";
import { parseMediaPlaylist } from "./media";

const SEGS = [Buffer.alloc(1200, 1), Buffer.alloc(900, 2), Buffer.alloc(1500, 3)];
const JOINED = Buffer.concat(SEGS);

describe("parseMediaPlaylist", () => {
  it("lists segments in order, reads the media sequence and sees the end marker", () => {
    const p = parseMediaPlaylist(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:10",
        "#EXT-X-MEDIA-SEQUENCE:42",
        "#EXTINF:10.0,",
        "seg0.ts",
        "#EXTINF:9.5,",
        "sub/seg1.ts",
        "#EXT-X-ENDLIST",
      ].join("\n"),
      "https://cdn.example/a/media.m3u8",
    );
    expect(p.segments.map((s) => s.url)).toEqual(["https://cdn.example/a/seg0.ts", "https://cdn.example/a/sub/seg1.ts"]);
    expect(p.segments.map((s) => s.duration)).toEqual([10, 9.5]);
    expect(p.mediaSequence).toBe(42);
    expect(p.hasEndlist).toBe(true);
    expect(parseMediaPlaylist("#EXTM3U\n#EXTINF:4,\ns.ts", "https://cdn.example/m.m3u8").hasEndlist).toBe(false);
  });
});

describe("downloadHls", () => {
  let dir = "";
  let server: Server;
  let base = "";
  let playlist = "";
  let cutFirstSeg2 = 0;
  let delayMs = 0;
  const hits: { url: string; range?: string }[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "webdl-hls-"));
    hits.length = 0;
    cutFirstSeg2 = 0;
    delayMs = 0;
    playlist = [
      "#EXTM3U",
      "#EXT-X-MEDIA-SEQUENCE:0",
      "#EXT-X-TARGETDURATION:4",
      ...SEGS.flatMap((_, i) => ["#EXTINF:4.0,", `/seg${i}.ts`]),
      "#EXT-X-ENDLIST",
    ].join("\n");
    server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      hits.push({ url, range: req.headers.range });
      if (url === "/master.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n/media.m3u8?token=abc\n");
        return;
      }
      if (url.startsWith("/media.m3u8")) {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(playlist);
        return;
      }
      const m = /^\/seg(\d)\.ts$/.exec(url.split("?")[0]);
      if (!m) {
        res.writeHead(404).end();
        return;
      }
      const index = Number(m[1]);
      const body = SEGS[index];
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const range = req.headers.range;
      if (range) {
        const start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
        res.writeHead(206, { "content-length": String(body.length - start), "content-range": `bytes ${start}-${body.length - 1}/${body.length}` });
        res.end(body.subarray(start));
        return;
      }
      res.writeHead(200, { "content-length": String(body.length) });
      if (index === 2 && cutFirstSeg2 > 0) {
        const cut = cutFirstSeg2;
        cutFirstSeg2 = 0;
        res.write(body.subarray(0, cut));
        setTimeout(() => res.destroy(new Error("socket hang up")), 5);
        return;
      }
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });

  const opts = () => ({
    url: `${base}/master.m3u8`,
    headers: { Referer: "https://host.example/", Cookie: "a=1; b=2" },
    temp: path.join(dir, "job.part"),
    final: path.join(dir, "job.mkv"),
    connections: 2,
    retries: 2,
    remux: async (joined: string, final: string) => {
      const { copyFile } = await import("node:fs/promises");
      await copyFile(joined, final);
      return true;
    },
  });

  it("follows one master level, downloads every segment and joins them in playlist order", async () => {
    const result = await downloadHls(opts());
    expect(result.segments).toBe(3);
    expect(result.remuxed).toBe(true);
    expect(result.bytes).toBe(JOINED.length);
    expect(await readFile(path.join(dir, "job.mkv"))).toEqual(JOINED);
    // Segment order is the playlist's, not the order the workers finished in.
    expect(await readdir(dir)).toEqual(["job.mkv"]);
    expect(await readState(stateFileFor(path.join(dir, "job.part")))).toBeNull();
  });

  it("resumes one segment inside its own file from the saved offsets", async () => {
    const temp = path.join(dir, "job.part");
    const seg1 = `${temp.replace(/\.part$/, "")}.seg.1`;
    await (await import("node:fs/promises")).writeFile(seg1, SEGS[1].subarray(0, 300));
    await writeState(stateFileFor(temp), {
      version: 1,
      jobId: "job",
      kind: "hls",
      signature: "3:0",
      url: `${base}/master.m3u8`,
      total: 0,
      connections: 2,
      segments: [0, 300, 0],
      temp,
      final: path.join(dir, "job.mkv"),
      headers: { Cookie: "[redacted]" },
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const result = await downloadHls({ ...opts(), resume: (await readState(stateFileFor(temp))) ?? undefined });
    expect(result.bytes).toBe(JOINED.length);
    expect(await readFile(path.join(dir, "job.mkv"))).toEqual(JOINED);
    const resumed = hits.find((h) => h.url.startsWith("/seg1.ts"));
    expect(resumed?.range).toBe("bytes=300-");
  });

  it("resumes a segment that dropped mid-stream, inside its own offset", async () => {
    cutFirstSeg2 = 700;
    const result = await downloadHls(opts());
    expect(await readFile(path.join(dir, "job.mkv"))).toEqual(JOINED);
    expect(result.bytes).toBe(JOINED.length);
    const seg2Hits = hits.filter((h) => h.url.startsWith("/seg2.ts"));
    expect(seg2Hits.length).toBeGreaterThanOrEqual(2);
    expect(seg2Hits.some((h) => h.range === "bytes=700-")).toBe(true);
  });

  it("restarts from zero when the playlist changed and says so once", async () => {
    const temp = path.join(dir, "job.part");
    const stale = `${temp.replace(/\.part$/, "")}.seg.0`;
    await (await import("node:fs/promises")).writeFile(stale, Buffer.alloc(5000, 9));
    await writeState(stateFileFor(temp), {
      version: 1,
      jobId: "job",
      kind: "hls",
      signature: "2:0",
      url: `${base}/master.m3u8`,
      total: 0,
      connections: 2,
      segments: [5000, 0],
      temp,
      final: path.join(dir, "job.mkv"),
      headers: {},
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const result = await downloadHls({ ...opts(), resume: (await readState(stateFileFor(temp))) ?? undefined });
    expect(result.notes.join(" ")).toContain("the playlist changed (2:0 -> 3:0)");
    expect(await readFile(path.join(dir, "job.mkv"))).toEqual(JOINED);
  });

  it("cancel deletes every segment and the state file", async () => {
    delayMs = 40;
    const controller = new AbortController();
    const temp = path.join(dir, "job.part");
    const run = downloadHls({ ...opts(), signal: controller.signal });
    await new Promise((r) => setTimeout(r, 60));
    controller.abort();
    await expect(run).rejects.toMatchObject({ code: "cancelled" });
    const left = await readdir(dir).catch(() => [] as string[]);
    expect(left).toEqual([]);
    expect(await readState(stateFileFor(temp))).toBeNull();
  });

  it("keeps the joined file when the remux fails", async () => {
    const result = await downloadHls({ ...opts(), remux: async () => false });
    expect(result.remuxed).toBe(false);
    expect(result.notes.join(" ")).toContain("the MPEG-TS file was kept");
    expect(await readFile(path.join(dir, "job.mkv"))).toEqual(JOINED);
  });

  it("refuses a live playlist: that stays on the FFmpeg path", async () => {
    playlist = ["#EXTM3U", "#EXT-X-TARGETDURATION:4", "#EXTINF:4.0,", "/seg0.ts"].join("\n");
    await expect(downloadHls(opts())).rejects.toMatchObject({ code: "hls-live" });
    expect(await stat(path.join(dir, "job.part")).catch(() => null)).toBeNull();
  });

  it("cleanHlsTemp removes only this job's segment files", async () => {
    const temp = path.join(dir, "job.part");
    await (await import("node:fs/promises")).writeFile(`${dir}/job.seg.0`, "x");
    await (await import("node:fs/promises")).writeFile(`${dir}/other.seg.0`, "x");
    await cleanHlsTemp(temp);
    expect((await readdir(dir)).sort()).toEqual(["other.seg.0"]);
  });
});
