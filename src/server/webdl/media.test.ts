import { describe, expect, it } from "vitest";
import {
  classifyUrl,
  ffmpegHeaderBlock,
  isLivePlaylist,
  isMasterPlaylist,
  mediaRequests,
  parseMasterAudioUrl,
  parseMasterPlaylist,
  parseMediaPlaylist,
  playlistDuration,
  replayHeaders,
} from "./media";
import { LIVE_PLAYLIST, MASTER_PLAYLIST, MEDIA_PLAYLIST, UA, voeFixture } from "./fixtures";

describe("classifyUrl", () => {
  it("recognises manifests and files", () => {
    expect(classifyUrl("https://a.test/hls/master.m3u8?token=1")).toBe("hls");
    expect(classifyUrl("https://a.test/manifest.mpd")).toBe("mpd");
    expect(classifyUrl("https://a.test/v/video.mp4?x=1")).toBe("mp4");
    expect(classifyUrl("https://a.test/v/clip.M4V")).toBe("mp4");
  });

  it("only treats .ts as a segment when the path looks like one", () => {
    expect(classifyUrl("https://a.test/hls/seg_004.ts")).toBe("segment");
    expect(classifyUrl("https://a.test/hls/chunk-9.ts?sig=1")).toBe("segment");
    expect(classifyUrl("https://a.test/_next/static/chunks/main.ts")).toBeNull();
    expect(classifyUrl("https://a.test/app/index.tsx")).toBeNull();
  });

  it("ignores non-media and non-http urls", () => {
    expect(classifyUrl("https://a.test/player.js")).toBeNull();
    expect(classifyUrl("data:video/mp4;base64,AAAA")).toBeNull();
    expect(classifyUrl("not a url")).toBeNull();
  });
});

describe("replayHeaders", () => {
  it("keeps only the headers a CDN checks, with canonical names", () => {
    const h = replayHeaders({ referer: "https://p.test/e/1", origin: "https://p.test", cookie: "a=b", "user-agent": "UA", accept: "*/*", "sec-fetch-mode": "cors", range: "bytes=0-" });
    expect(h).toEqual({ Referer: "https://p.test/e/1", Origin: "https://p.test", Cookie: "a=b", "User-Agent": "UA", Accept: "*/*" });
  });

  it("fills in the page as Referer/Origin when the capture had none", () => {
    const h = replayHeaders({}, { pageUrl: "https://voe.sx/e/xyz", userAgent: UA, cookies: "c=1" });
    expect(h).toMatchObject({ Referer: "https://voe.sx/e/xyz", Origin: "https://voe.sx", "User-Agent": UA, Cookie: "c=1" });
  });
});

describe("mediaRequests", () => {
  it("ranks a master playlist above variants, files and segments", () => {
    const f = voeFixture();
    const list = mediaRequests(
      [
        ...f.requests,
        { ...f.requests[0], url: "https://delivery.voe.test/hls/x/seg_001.ts", body: undefined },
        { ...f.requests[0], url: "https://delivery.voe.test/hls/x/master.m3u8", body: MASTER_PLAYLIST },
      ],
      { pageUrl: f.pageUrl, userAgent: UA, cookies: f.cookies },
    );
    expect(list[0]).toMatchObject({ kind: "hls", url: expect.stringContaining("master.m3u8") });
    expect(list[0].headers.Referer).toBe("https://voe.sx/e/fixture1");
    expect(list.at(-1)?.kind).toBe("segment");
  });

  it("drops failed requests", () => {
    const f = voeFixture();
    const list = mediaRequests([{ ...f.requests[0], status: 403 }]);
    expect(list).toHaveLength(0);
  });
});

describe("HLS playlists", () => {
  it("parses a master and sorts variants best first", () => {
    const variants = parseMasterPlaylist(MASTER_PLAYLIST, "https://cdn.test/hls/master.m3u8");
    expect(variants.map((v) => v.resolution)).toEqual(["1920x1080", "1280x720", "640x360"]);
    expect(variants[0].url).toBe("https://cdn.test/hls/1080/index.m3u8");
    expect(variants[0].bandwidth).toBe(5200000);
  });

  it("resolves absolute and root-relative variant URIs", () => {
    const text = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1x1\n/abs/x.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nhttps://other.test/y.m3u8\n`;
    const v = parseMasterPlaylist(text, "https://cdn.test/hls/master.m3u8");
    expect(v.map((x) => x.url)).toEqual(["https://cdn.test/abs/x.m3u8", "https://other.test/y.m3u8"]);
  });

  it("sums the media playlist duration and spots live playlists", () => {
    expect(isMasterPlaylist(MASTER_PLAYLIST)).toBe(true);
    expect(isMasterPlaylist(MEDIA_PLAYLIST)).toBe(false);
    expect(playlistDuration(MEDIA_PLAYLIST)).toBe(14.5);
    expect(isLivePlaylist(MEDIA_PLAYLIST)).toBe(false);
    expect(isLivePlaylist(LIVE_PLAYLIST)).toBe(true);
  });

  it("reads EXT-X-MAP init segments, the default audio rendition and refuses encryption", () => {
    const media = parseMediaPlaylist(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-MAP:URI=\"init.mp4\"",
        "#EXTINF:6,",
        "seg0.m4s",
        "#EXTINF:6,",
        "seg1.m4s",
        "#EXT-X-ENDLIST",
      ].join("\n"),
      "https://cdn.test/hls/video/index.m3u8",
    );
    expect(media.map).toBe("https://cdn.test/hls/video/init.mp4");
    expect(media.segments.map((s) => s.map)).toEqual(["https://cdn.test/hls/video/init.mp4", "https://cdn.test/hls/video/init.mp4"]);
    const encrypted = parseMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:1,\ns.ts\n#EXT-X-ENDLIST', "https://cdn.test/m.m3u8");
    expect(encrypted.encryption).toBe("AES-128");
    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Other",DEFAULT=NO,URI="other.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English, Mandarin",DEFAULT=YES,URI="audio.m3u8"',
      "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,AUDIO=\"a\"",
      "video.m3u8",
    ].join("\n");
    expect(parseMasterAudioUrl(master, "https://cdn.test/hls/master.m3u8")).toBe("https://cdn.test/hls/audio.m3u8");
  });

  it("builds an ffmpeg -headers block without the user agent", () => {
    const block = ffmpegHeaderBlock({ Referer: "https://voe.sx/e/1", Origin: "https://voe.sx", "User-Agent": UA });
    expect(block).toBe("Referer: https://voe.sx/e/1\r\nOrigin: https://voe.sx\r\n");
    expect(ffmpegHeaderBlock({ "User-Agent": UA })).toBeNull();
  });
});
