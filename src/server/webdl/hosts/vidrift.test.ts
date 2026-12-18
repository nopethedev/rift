import { describe, expect, it } from "vitest";
import { resolveHostUrl } from "../resolve";
import { memoryStore } from "../cache";
import { vidriftAdapter, extractEmbedMeta, embedMedia, pickVidrift } from "./vidrift";
import type { CaptureResult } from "../engine";
import type { CapturedRequest, PickContext } from "../types";

const PAGE = "https://embed.vidrift.net/embed/movie/438631";
const BIGBANG = "https://hazel9.example/p/66f9add21b075f04/index.m3u8?cdn=e1";
const FALLBACK = "https://hazel9.example/p/66f9add21b075f04/index.m3u8?cdn=pl";

const MASTER = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720",
  "video_720.m3u8",
  "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080",
  "video_1080.m3u8",
  "",
].join("\n");
const MEDIA = ["#EXTM3U", "#EXT-X-TARGETDURATION:6", "#EXTINF:6,", "seg1.ts", "#EXT-X-ENDLIST", ""].join("\n");

function embedHtml(meta: Record<string, unknown>, extra = ""): string {
  return `<!doctype html><html><head><title>Player</title></head><body>${extra}<script>var embedMeta = ${JSON.stringify(
    meta,
  )};</script></body></html>`;
}

function vidriftHtml(): string {
  return embedHtml({
    type: "movie",
    tmdbId: "438631",
    bigbangUrl: BIGBANG,
    bigbangFallback: FALLBACK,
    source: 0,
    playbackToken: "token",
  });
}

function req(over: Partial<CapturedRequest> = {}): CapturedRequest {
  return {
    url: "https://cdn.vidrift.test/master.m3u8",
    method: "GET",
    status: 200,
    resourceType: "fetch",
    requestHeaders: { referer: PAGE, "user-agent": "VidRiftTest/1.0" },
    body: MASTER,
    contentType: "application/vnd.apple.mpegurl",
    at: 100,
    ...over,
  };
}

function ctx(over: Partial<PickContext> = {}): PickContext {
  return {
    pageUrl: PAGE,
    finalUrl: PAGE,
    html: vidriftHtml(),
    requests: [],
    userAgent: "VidRiftTest/1.0",
    cookies: "cf_clearance=abc",
    challenge: "none",
    ...over,
  };
}

function captureOf(over: Partial<CaptureResult> = {}): CaptureResult {
  return {
    finalUrl: PAGE,
    title: "Player",
    html: vidriftHtml(),
    requests: [],
    userAgent: "VidRiftTest/1.0",
    cookies: "cf_clearance=abc",
    challenge: "none",
    log: [],
    json: [],
    ...over,
  };
}

interface FakeOptions {
  primaryHtml?: string;
  primaryStatus?: number;
  mirrorHtml?: string;
  mirrorStatus?: number;
}

/** Serves the embed pages, the master playlist and its variants for both the probe and the HLS expansion. */
function fakeFetch(opts: FakeOptions = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://embed.vidrift.net/")) {
      return new Response(opts.primaryHtml ?? vidriftHtml(), {
        status: opts.primaryStatus ?? 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (url.startsWith("https://embed.vidrift.in/")) {
      return new Response(opts.mirrorHtml ?? vidriftHtml(), {
        status: opts.mirrorStatus ?? 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (url.includes("master.m3u8") || url.includes("index.m3u8")) {
      return new Response(MASTER, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
    }
    return new Response(MEDIA, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
  }) as typeof fetch;
}

describe("VidRift embedMeta parsing", () => {
  it("reads the inline embedMeta JSON, including braces inside strings", () => {
    const html = `var embedMeta = {"bigbangUrl":"${BIGBANG}","title":"A } title","bigbangFallback":"${FALLBACK}"};</script>`;
    expect(extractEmbedMeta(html)).toMatchObject({
      bigbangUrl: BIGBANG,
      title: "A } title",
      bigbangFallback: FALLBACK,
    });
  });

  it("returns null for missing or broken JSON and still reads quoted fields as a fallback", () => {
    expect(extractEmbedMeta("<html><title>Just a moment...</title></html>")).toBeNull();
    expect(extractEmbedMeta("var embedMeta = {broken};")).toBeNull();
    const html = `<script>var embedMeta = {"bigbangUrl":"${BIGBANG}","type":"movie"`; // cut short
    expect(embedMedia(html, PAGE)).toEqual([
      { url: BIGBANG, kind: "hls", note: "read bigbangUrl from the page HTML" },
    ]);
  });

  it("lists bigbangUrl first, then its fallback, and ignores non-media fields", () => {
    const html = embedHtml({
      type: "movie",
      tmdbId: "438631",
      bigbangUrl: BIGBANG,
      bigbangFallback: FALLBACK,
      evionUrl: "",
      selfhostUrl: "https://cdn.example/selfhost.mp4",
    });
    const urls = embedMedia(html, PAGE);
    expect(urls.map((c) => [c.url, c.kind])).toEqual([
      [BIGBANG, "hls"],
      [FALLBACK, "hls"],
      ["https://cdn.example/selfhost.mp4", "mp4"],
    ]);
  });
});

describe("VidRift host adapter", () => {
  it("matches both VidRift domains and keeps the embed page URL", () => {
    expect(vidriftAdapter.matches(new URL(PAGE))).toBe(true);
    expect(vidriftAdapter.matches(new URL("https://embed.vidrift.in/embed/tv/1399/1/1"))).toBe(true);
    expect(vidriftAdapter.matches(new URL("https://vidrift.net/"))).toBe(true);
    expect(vidriftAdapter.matches(new URL("https://example.com/embed/movie/1"))).toBe(false);
    expect(vidriftAdapter.pageUrl(new URL(PAGE))).toBe(PAGE);
  });

  it("picks the media request the browser captured, with its replay headers", () => {
    const picked = pickVidrift(ctx({ requests: [req()] }));
    expect(picked).toMatchObject({
      host: "vidrift",
      kind: "hls",
      url: "https://cdn.vidrift.test/master.m3u8",
      masterUrl: "https://cdn.vidrift.test/master.m3u8",
    });
    expect(picked?.headers).toMatchObject({
      Referer: PAGE,
      Origin: "https://embed.vidrift.net",
      "User-Agent": "VidRiftTest/1.0",
      Cookie: "cf_clearance=abc",
    });
    expect(picked?.notes.join(" ")).toMatch(/browser requested this HLS playlist/);
  });

  it("falls back to embedMeta.bigbangUrl when the player had not asked for media yet", () => {
    const picked = pickVidrift(ctx({ requests: [] }));
    expect(picked).toMatchObject({ host: "vidrift", kind: "hls", url: BIGBANG, masterUrl: BIGBANG });
    expect(picked?.notes.join(" ")).toMatch(/read bigbangUrl from the page's embedMeta JSON/);
    expect(picked?.headers.Referer).toBe(PAGE);
  });

  it("uses bigbangFallback when bigbangUrl is absent, and a direct MP4 when that is all the page gives", () => {
    const fallback = pickVidrift(ctx({ html: embedHtml({ bigbangFallback: FALLBACK }) }));
    expect(fallback).toMatchObject({ kind: "hls", url: FALLBACK });
    const mp4 = pickVidrift(ctx({ html: embedHtml({ selfhostUrl: "https://cdn.example/movie.mp4" }) }));
    expect(mp4).toMatchObject({ kind: "mp4", url: "https://cdn.example/movie.mp4" });
    expect(mp4?.masterUrl).toBeUndefined();
  });

  it("prefers captured HLS over the page's fallback, and returns null on a block page with no stream", () => {
    const captured = pickVidrift(ctx({ requests: [req()] }));
    expect(captured?.url).toBe("https://cdn.vidrift.test/master.m3u8");
    expect(pickVidrift(ctx({ html: "<html><title>Just a moment...</title></html>", requests: [] }))).toBeNull();
  });

  it("probes embed.vidrift.net and falls back to embed.vidrift.in when the primary is blocked", async () => {
    const seen: string[] = [];
    const base = fakeFetch({ primaryStatus: 403, primaryHtml: "<html><title>Just a moment...</title></html>" });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(input));
      return base(input, init);
    }) as typeof fetch;
    const step = await vidriftAdapter.resolvePageUrl!(new URL(PAGE), { fetchImpl });
    expect(step?.pageUrl).toBe("https://embed.vidrift.in/embed/movie/438631");
    expect(step?.notes.join(" ")).toMatch(/embed\.vidrift\.net gave HTTP 403/);
    expect(step?.notes.join(" ")).toMatch(/using embed\.vidrift\.in, the same player/);
    expect(seen).toEqual([PAGE, "https://embed.vidrift.in/embed/movie/438631"]);
  });

  it("keeps the primary URL when both probes fail and no probe when the mirror URL is already in use", async () => {
    const down = (async () => new Response("<html>blocked</html>", { status: 503 })) as typeof fetch;
    expect(await vidriftAdapter.resolvePageUrl!(new URL(PAGE), { fetchImpl: down })).toBeNull();
    const calls: string[] = [];
    const spy = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(vidriftHtml(), { status: 200 });
    }) as typeof fetch;
    const mirror = "https://embed.vidrift.in/embed/movie/438631";
    const step = await vidriftAdapter.resolvePageUrl!(new URL(mirror), { fetchImpl: spy });
    expect(step).toEqual({ pageUrl: mirror, notes: [] });
    expect(calls).toEqual([]);
  });

  it("resolves through the normal resolve pipeline with a mocked browser capture", async () => {
    const store = memoryStore();
    const { stream } = await resolveHostUrl(PAGE, {
      capture: async () => captureOf({ requests: [req()] }),
      fetchImpl: fakeFetch(),
      store,
    });
    expect(stream.host).toBe("vidrift");
    expect(stream.kind).toBe("hls");
    expect(stream.pageUrl).toBe(PAGE);
    expect(stream.masterUrl).toBe("https://cdn.vidrift.test/master.m3u8");
    expect(stream.url).toBe("https://cdn.vidrift.test/video_1080.m3u8");
    expect(stream.variants).toHaveLength(2);
    expect(stream.durationSec).toBe(6);
    expect(stream.notes.join(" ")).toMatch(/picked 1920x1080/);
    expect(stream.headers.Referer).toBe(PAGE);
    const cached = (await store.list()).find((r) => r.key.startsWith("link:"));
    expect(cached).toBeTruthy();
  });

  it("resolves from embedMeta in the page when the capture has no media request yet", async () => {
    const { stream } = await resolveHostUrl(PAGE, {
      capture: async () => captureOf({ requests: [] }),
      fetchImpl: fakeFetch(),
      store: memoryStore(),
    });
    expect(stream.host).toBe("vidrift");
    expect(stream.masterUrl).toBe(BIGBANG);
    expect(stream.url).toBe("https://hazel9.example/p/66f9add21b075f04/video_1080.m3u8");
    expect(stream.notes.join(" ")).toMatch(/embedMeta/);
  });

  it("uses the mirror page when the primary probe is blocked, then resolves its capture", async () => {
    const seen: string[] = [];
    const base = fakeFetch({ primaryStatus: 403, primaryHtml: "<html><title>Just a moment...</title></html>" });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://embed.vidrift.in/")) seen.push(url);
      return base(input, init);
    }) as typeof fetch;
    const { stream } = await resolveHostUrl(PAGE, {
      capture: async (pageUrl) => {
        seen.push(pageUrl);
        return captureOf({ finalUrl: pageUrl, html: vidriftHtml(), requests: [] });
      },
      fetchImpl,
      store: memoryStore(),
    });
    expect(seen).toEqual(["https://embed.vidrift.in/embed/movie/438631", "https://embed.vidrift.in/embed/movie/438631"]);
    expect(stream.pageUrl).toBe("https://embed.vidrift.in/embed/movie/438631");
    expect(stream.notes.join(" ")).toMatch(/using embed\.vidrift\.in, the same player/);
    expect(stream.masterUrl).toBe(BIGBANG);
  });
});
