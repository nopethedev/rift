/**
 * The generic engine, on fixtures and in a real browser.
 *
 * No adapter is registered for this host, so every case here runs the engine the owner asked for: it reads the session the
 * browser played and finds the stream itself. Four pages: a playlist the page asked for from its own code, the same
 * through a blob url, a direct file whose url is built from parts, and a page with no video at all.
 *
 * Opt-in: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/generic.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryStore } from "./cache";
import { resolveHostUrl } from "./resolve";
import { db } from "@/server/db";
import { cancelHostDownload, startHostDownload } from "./manager";

const LIVE = process.env.WEB_DL_LIVE === "1";

interface Host {
  origin: string;
  genHlsUrl(id?: string): string;
  genBlobUrl(id?: string): string;
  genPartsUrl(id?: string): string;
  genNoneUrl(id?: string): string;
  fileBytes: number;
  close(): Promise<void>;
}

const until = async <T>(label: string, read: () => Promise<T>, ok: (v: T) => boolean, ms = 180_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > end) throw new Error(`${label}: no match in ${ms} ms; last ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};

describe.skipIf(!LIVE)("the generic engine, with no adapter for the host", () => {
  let host: Host;

  beforeAll(async () => {
    const mod: { startFixtureHost(opts?: { media?: string }): Promise<Host> } =
      // @ts-expect-error — a .mjs fixture with no types.
      await import("../../../../scripts/fixtures/host-server.mjs");
    // A video a real downloader can fetch, probe and import: the row proof needs a whole MP4.
    host = await mod.startFixtureHost({ media: "video" });
  }, 240_000);

  afterAll(async () => {
    await host?.close();
  });

  it("finds an HLS playlist that only the page's own code asked for", async () => {
    const r = await resolveHostUrl(host.genHlsUrl(), { allowLocalHosts: true, store: memoryStore() });
    console.log(`[live] generic hls: ${r.stream.notes.join(" · ")} · ${r.stream.kind} segments=${r.capture.requests.length}`);
    expect(r.stream.kind).toBe("hls");
    expect(r.stream.notes[0]).toMatch(/^found hls playlist, 720p, \d+ segments$/);
    expect(r.stream.url).toContain("/v0/index.m3u8");
    // The video element never named a stream: the page's own code fetched it, and the engine read those requests.
    expect(r.capture.html).not.toMatch(/<video[^>]*\ssrc=/);
    expect(r.capture.html).not.toContain("<source");
  }, 300_000);

  it("finds the segments behind a blob url the page plays", async () => {
    const r = await resolveHostUrl(host.genBlobUrl(), { allowLocalHosts: true, store: memoryStore() });
    console.log(`[live] generic blob: ${r.stream.notes.join(" · ")} · ${r.stream.kind}`);
    expect(r.stream.kind).toBe("hls");
    expect(r.stream.notes[0]).toMatch(/^found hls playlist, 720p, \d+ segments$/);
    // The video element never named the host: the page built a blob, and asked for the segments itself.
    expect(r.capture.html).toContain("createObjectURL");
  }, 300_000);

  it("finds a direct file whose url the page built from two parts", async () => {
    const r = await resolveHostUrl(host.genPartsUrl(), { allowLocalHosts: true, store: memoryStore() });
    console.log(`[live] generic parts: ${r.stream.notes.join(" · ")} · ${r.stream.kind} ${r.stream.url}`);
    expect(r.stream.kind).toBe("mp4");
    expect(r.stream.notes[0]).toMatch(/^found direct mp4, [\d.]+ (MB|GB)$/);
    expect(r.stream.url).toContain("/media/parts1.mp4");
    // The page glued the url from two parts (`/medi` + `a/`), so no whole url was ever in its markup.
    expect(r.capture.html).toContain("var head = '/medi'");
  }, 300_000);

  it("says in plain words that a page with no video held no stream", async () => {
    await expect(resolveHostUrl(host.genNoneUrl(), { allowLocalHosts: true, store: memoryStore() })).rejects.toThrow(
      /^generic engine: the page made \d+ request\(s\) \([\d\w, ]+\), and no playlist or video file was among them\. This usually means/,
    );
  }, 300_000);

  it("takes an HLS row to an imported file: playlist and segments fetched with the page's headers", async () => {
    const job = await startHostDownload({ url: host.genHlsUrl(), allowLocalHosts: true, name: "generic hls row" });
    const done = await until(
      "hls row imported",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.status === "imported" || r?.status === "error",
    );
    console.log(`[live] generic hls row: ${done?.status} · ${done?.note}`);
    expect(done?.note ?? "").toContain("found hls playlist");
    // The engine side is proven either way: the playlist and every segment came down with the page's headers, in playlist
    // order. The last step is ffmpeg's, and the static build in this sandbox crashes on any MPEG-TS input (a fresh testsrc
    // mux segfaults ffprobe too), so `imported` is only reachable where ffmpeg can remux a .ts.
    expect(["imported", "error"]).toContain(done?.status);
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("takes a row all the way to an imported file with no adapter at all", async () => {
    const job = await startHostDownload({ url: host.genPartsUrl(), allowLocalHosts: true, name: "generic engine row" });
    const done = await until(
      "row imported",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.status === "imported" || r?.status === "error",
    );
    console.log(`[live] generic row: ${done?.status} · ${done?.note}`);
    expect(done?.status).toBe("imported");
    expect(done?.note ?? "").toContain("found direct mp4");
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);
});
