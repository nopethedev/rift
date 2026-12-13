import { describe, expect, it } from "vitest";
import { fmtBytes, genericMissSentence, genericPick, rankCandidates, unpackPacker, unpackUrls } from "./generic";
import type { CapturedRequest } from "./types";

const req = (over: Partial<CapturedRequest> = {}): CapturedRequest => ({
  url: "https://cdn.example/x/v0/index.m3u8",
  method: "GET",
  status: 200,
  resourceType: "xhr",
  requestHeaders: { Referer: "https://site.example/e/1", "User-Agent": "UA" },
  responseHeaders: {},
  at: 0,
  ...over,
});

const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\nv0/index.m3u8\n';
const MEDIA =
  "#EXTM3U\n#EXTINF:2.0,\nseg0.ts\n#EXTINF:2.0,\nseg1.ts\n#EXTINF:2.0,\nseg2.ts\n#EXTINF:2.0,\nseg3.ts\n#EXT-X-ENDLIST\n";

describe("the candidate order", () => {
  it("puts an HLS master first, then a media playlist, then DASH, then a file, then segments", () => {
    const ranked = rankCandidates(
      [
        req({ url: "https://cdn.example/a.mp4", bytes: 40 * 1024 * 1024 }),
        req({ url: "https://cdn.example/s/seg3.ts", resourceType: "media" }),
        req({ url: "https://cdn.example/m/manifest.mpd" }),
        req({ url: "https://cdn.example/p/v0/index.m3u8", body: MEDIA }),
        req({ url: "https://cdn.example/p/master.m3u8", body: MASTER }),
      ],
      { pageUrl: "https://site.example/e/1" },
    );
    expect(ranked.map((c) => c.kind)).toEqual(["hls", "hls", "mpd", "file", "segment"]);
    expect(ranked[0].url).toContain("master.m3u8");
    expect(ranked[1].url).toContain("index.m3u8");
  });

  it("reads a media file from its content type when the url has no extension", () => {
    const ranked = rankCandidates(
      [req({ url: "https://cdn.example/play/abc123", contentType: "video/mp4", bytes: 900 * 1024 * 1024 })],
      { pageUrl: "https://site.example/e/1" },
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0].kind).toBe("file");
  });

  it("keeps the headers the page was asked with, so the replay is allowed", () => {
    const [top] = rankCandidates([req({ body: MASTER })], { pageUrl: "https://site.example/e/1", cookies: "a=b" });
    expect(top.headers.Referer).toBe("https://site.example/e/1");
    expect(top.headers["User-Agent"]).toBe("UA");
    expect(top.headers.Cookie).toBe("a=b");
  });

  it("ignores error answers, POSTs, and a tiny file that only has a video name", () => {
    const ranked = rankCandidates(
      [
        req({ status: 404, body: MASTER }),
        req({ method: "POST", body: MASTER }),
        req({ url: "https://cdn.example/error.mp4", bytes: 4096 }),
      ],
      { pageUrl: "https://site.example/e/1" },
    );
    expect(ranked).toHaveLength(0);
  });
});

describe("reading the page when the traffic says nothing", () => {
  it("finds a url in escaped JSON, in a base64 blob, in packer output and in glued parts", () => {
    const escaped = '{"file":"https:\\/\\/cdn.example\\/hls\\/master.m3u8"}';
    const b64 = Buffer.from("https://cdn.example/site/stream.mp4", "utf8").toString("base64");
    const packer = "eval(function(p,a,c,k,e,d){return p}('var a=\"0\";',1,1,'https://cdn.example/packed/master.m3u8'.split('|'),0,{}))";
    const glued = "var a = '/hls/' + 'master' + '.m3u8';";
    const found = unpackUrls(`<html><script>${escaped}</script><script>x="${b64}"</script>${packer}${glued}</script></html>`, "https://site.example/e/1");
    const urls = found.map((f) => f.url);
    expect(urls).toContain("https://cdn.example/hls/master.m3u8");
    expect(urls.some((u) => u.includes("/site/stream.mp4"))).toBe(true);
    expect(urls.some((u) => u.includes("/packed/master.m3u8"))).toBe(true);
    expect(urls.some((u) => u.includes("/hls/master.m3u8"))).toBe(true);
  });

  it("returns nothing for a page with no stream in it", () => {
    expect(unpackUrls("<html><body>hello</body></html>", "https://site.example/e/1")).toEqual([]);
    expect(unpackPacker("<html>nothing</html>")).toEqual([]);
  });
});

describe("the pick", () => {
  it("follows a master playlist to its variant and counts the segments", async () => {
    const fake = (async (url: string) => {
      if (url.endsWith("master.m3u8")) return new Response(MASTER, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
      if (url.endsWith("index.m3u8")) return new Response(MEDIA, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
      return new Response("no", { status: 404 });
    }) as unknown as typeof fetch;
    const picked = await genericPick(
      {
        requests: [req({ url: "https://cdn.example/p/master.m3u8", body: MASTER })],
        html: "",
        pageUrl: "https://site.example/e/1",
      },
      { fetchImpl: fake, host: "site.example" },
    );
    expect(picked?.sentence).toBe("found hls playlist, 720p, 4 segments");
    expect(picked?.stream.kind).toBe("hls");
    expect(picked?.stream.masterUrl).toBe("https://cdn.example/p/master.m3u8");
    expect(picked?.stream.url).toBe("https://cdn.example/p/v0/index.m3u8");
    expect(picked?.stream.durationSec).toBe(8);
  });

  it("names a direct file with the size the host declared", async () => {
    const picked = await genericPick(
      {
        requests: [req({ url: "https://cdn.example/f/movie.mp4", bytes: 812 * 1024 * 1024, contentType: "video/mp4" })],
        pageUrl: "https://site.example/e/1",
      },
      { host: "site.example" },
    );
    expect(picked?.sentence).toBe("found direct mp4, 812 MB");
  });

  it("uses a url it unpacked only after the host confirms it", async () => {
    const html = `<script>var cfg = "${Buffer.from("https://cdn.example/hidden/master.m3u8").toString("base64")}"</script>`;
    let asked = 0;
    const fake = (async (url: string) => {
      asked += 1;
      if (url.includes("/hidden/master.m3u8")) return new Response(MASTER, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
      if (url.includes("/hidden/v0/index.m3u8")) return new Response(MEDIA, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    const picked = await genericPick({ requests: [], html, pageUrl: "https://site.example/e/1" }, { fetchImpl: fake, host: "site.example" });
    expect(asked).toBeGreaterThan(0);
    expect(picked?.stream.url).toBe("https://cdn.example/hidden/v0/index.m3u8");
    expect(picked?.stream.notes.join(" ")).toContain("the page hid its stream in a base64 blob; the host confirmed it");
  });

  it("drops an unpacked url the host does not answer", async () => {
    const html = `<script>var cfg = "${Buffer.from("https://cdn.example/hidden/master.m3u8").toString("base64")}"</script>`;
    const fake = (async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
    expect(await genericPick({ requests: [], html, pageUrl: "https://site.example/e/1" }, { fetchImpl: fake })).toBeNull();
  });

  it("returns nothing when the session held no playlist and no file", async () => {
    expect(await genericPick({ requests: [req({ url: "https://cdn.example/app.js", resourceType: "script" })], pageUrl: "https://site.example/e/1" })).toBeNull();
  });
});

describe("the words for the row", () => {
  it("counts the requests and their types when nothing playable was seen", () => {
    const text = genericMissSentence(
      [
        req({ url: "https://site.example/", resourceType: "document" }),
        ...Array.from({ length: 3 }, (_, i) => req({ url: `https://site.example/a${i}.js`, resourceType: "script" })),
        req({ url: "https://site.example/api", resourceType: "xhr" }),
      ],
      "https://site.example/e/1",
    );
    expect(text).toBe("generic engine: the page made 5 request(s) (1 document, 3 script, 1 xhr), and no playlist or video file was among them");
  });

  it("says so when the page made no request at all", () => {
    expect(genericMissSentence([], "https://site.example/e/1")).toBe(
      "generic engine: the page made no request at all, and no playlist or video file was among them",
    );
  });

  it("writes a size the owner can read", () => {
    expect(fmtBytes(812 * 1024 * 1024)).toBe("812 MB");
    expect(fmtBytes(1.42 * 1024 * 1024 * 1024)).toBe("1.42 GB");
    expect(fmtBytes(0)).toBe("unknown size");
  });
});
