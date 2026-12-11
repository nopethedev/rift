/**
 * Saved page/network fixtures for the host downloader tests.
 *
 * These are *synthetic* fixtures built from the documented page shapes (the yt-dlp Voe plugin's deobfuscation chain, the
 * Streamtape robotlink `substring` trick, the DoodStream pass_md5 handshake), not captures of a real video. They pin the
 * parsers: if a host changes its player, these tests keep passing while the live page stops matching, which is why the
 * admin UI always shows what the adapter found.
 */
import { rot13 } from "../hosts/voe";
import type { CapturedRequest, PickContext } from "../types";

const JUNK = ["@$", "^^", "~@", "%?", "*~", "!!", "#&"];

/** Inverse of the Voe decoder, so the fixture exercises the real decode path. */
export function encodeVoePayload(data: unknown): string {
  const b1 = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
  const reversed = [...b1].reverse().join("");
  const shifted = [...reversed].map((c) => String.fromCharCode(c.charCodeAt(0) + 3)).join("");
  const b2 = Buffer.from(shifted, "utf8").toString("base64");
  let withJunk = "";
  for (let i = 0, n = 0; i < b2.length; i += 7, n++) withJunk += b2.slice(i, i + 7) + JUNK[n % JUNK.length];
  return rot13(withJunk);
}

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0";

export const MASTER_PLAYLIST = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2900000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080/index.m3u8
`;

export const MEDIA_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg_000.ts
#EXTINF:6.0,
seg_001.ts
#EXTINF:2.5,
seg_002.ts
#EXT-X-ENDLIST
`;

export const LIVE_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg_042.ts
`;

function req(url: string, at: number, referer: string, extra: Partial<CapturedRequest> = {}): CapturedRequest {
  const origin = new URL(referer).origin;
  return {
    url,
    method: "GET",
    status: 200,
    resourceType: "media",
    requestHeaders: {
      accept: "*/*",
      "user-agent": UA,
      referer,
      origin,
      cookie: "cf_clearance=fixture",
      "sec-fetch-mode": "cors",
    },
    responseHeaders: { "content-type": "application/vnd.apple.mpegurl" },
    at,
    ...extra,
  };
}

export interface Fixture {
  pageUrl: string;
  html: string;
  title: string;
  requests: CapturedRequest[];
  cookies: string;
  userAgent: string;
}

/** Voe: obfuscated JSON with an HLS master and a direct MP4 behind it. */
export function voeFixture(id = "fixture1"): Fixture {
  const payload = {
    source: `https://delivery.voe.test/hls/${id}/master.m3u8?token=abc123`,
    direct_access_url: `https://delivery.voe.test/mp4/${id}/video.mp4?token=abc123`,
    video_height: 1080,
  };
  const encoded = encodeVoePayload(payload);
  const html = `<!doctype html><html><head><title>Fixture Movie - VOE</title>
<script type="application/json">["${encoded}"]</script></head>
<body><div id="player"></div><video poster="https://img.voe.test/p.jpg"></video></body></html>`;
  return {
    pageUrl: `https://voe.sx/e/${id}`,
    html,
    title: "Fixture Movie",
    cookies: "cf_clearance=fixture; __cf_bm=1",
    userAgent: UA,
    requests: [req(`https://delivery.voe.test/hls/${id}/1080/index.m3u8?token=abc123`, 1200, `https://voe.sx/e/${id}`)],
  };
}

/** Voe page whose payload does not parse: only the captured request is left. */
export function voeBrokenFixture(id = "fixture2"): Fixture {
  const f = voeFixture(id);
  return {
    ...f,
    html: `<!doctype html><html><head><title>Fixture</title></head><body><div id="player"></div></body></html>`,
    requests: [req(`https://delivery.voe.test/hls/${id}/master.m3u8?token=zzz`, 900, `https://voe.sx/e/${id}`)],
  };
}

/** Streamtape: robotlink expression plus the CDN MP4 the player fetched. */
export function streamtapeFixture(id = "abc123"): Fixture {
  const html = `<!doctype html><html><head><title>Fixture Movie</title></head><body>
<div id="norobotlink"></div>
<div id="robotlink"></div>
<script type="text/javascript">
document.getElementById('robotlink').innerHTML = '//streamtape.test/get_video?id=${id}&expires=1700000000' + ('xxx&token=SECRETTOKEN').substring(3);
</script>
<video id="mainvideo" src=""></video>
</body></html>`;
  const referer = `https://streamtape.com/v/${id}`;
  const cdn = `https://tapecontent.test/get_video.mp4?id=${id}&token=RETTOKEN&expires=1700000000&stream=1`;
  return {
    pageUrl: referer,
    html,
    title: "Fixture Movie",
    cookies: "PHPSESSID=fixture",
    userAgent: UA,
    requests: [
      req(`https://streamtape.com/get_video?id=${id}&expires=1700000000&token=SECRETTOKEN`, 700, referer, { status: 302 }),
      req(cdn, 1300, referer, {
        requestHeaders: { accept: "*/*", "user-agent": UA, referer, origin: "https://streamtape.com" },
        responseHeaders: { "content-type": "video/mp4" },
      }),
    ],
  };
}

/** Streamtape page where only the robotlink block is available (no CDN request captured yet). */
export function streamtapeLinkOnlyFixture(id = "abc123"): Fixture {
  const f = streamtapeFixture(id);
  return { ...f, requests: [] };
}

/** DoodStream: pass_md5 handshake path plus the tokenised MP4 the player requested. */
export function doodFixture(hash = "0123456789abcdef", token = "tok123"): Fixture {
  const html = `<!doctype html><html><head><title>Fixture Movie</title></head><body>
<script>
  $.get('/pass_md5/${hash}/${token}', {token: '${token}'}, function (data) {
    const play = data + 'XXXXXXXXXX' + '?token=${token}&expiry=' + Date.now();
  });
</script>
</body></html>`;
  const pageUrl = "https://dood.test/e/fixture9";
  return {
    pageUrl,
    html,
    title: "Fixture Movie",
    cookies: "cf_clearance=fixture",
    userAgent: UA,
    requests: [
      req(`https://cloud.doodcdn.test/pass/${hash}/${token}`, 500, pageUrl, {
        requestHeaders: { accept: "*/*", "user-agent": UA, referer: pageUrl },
        responseHeaders: { "content-type": "text/plain" },
      }),
      // DoodStream CDN links have no file extension: the content type is what marks them as media.
      req(`https://cloud.doodcdn.test/pass/ABCDEFGHIJ?token=${token}&expiry=1700000000000`, 1400, pageUrl, {
        requestHeaders: { accept: "*/*", "user-agent": UA, referer: pageUrl, origin: "https://dood.test" },
        responseHeaders: { "content-type": "video/mp4" },
      }),
    ],
  };
}

/** DoodStream page opened through a `/d/` code (the shorter embed form): the player still uses `/e/`. */
export function doodDFixture(hash = "deadbeefcafe", token = "tokD"): Fixture {
  const pageUrl = "https://dood.wf/e/dshort1";
  const html = `<!doctype html><html><head><title>Fixture Movie</title></head><body>
<script>$.get('/pass_md5/${hash}/${token}', {token: '${token}'}, function (data) {});</script>
</body></html>`;
  return {
    pageUrl,
    html,
    title: "Fixture Movie",
    cookies: "cf_clearance=fixture",
    userAgent: UA,
    requests: [
      req(`https://cloud.doodcdn.test/pass/${hash}/ABCDEFGHIJ?token=${token}&expiry=1700000000000`, 1200, pageUrl, {
        requestHeaders: { accept: "*/*", "user-agent": UA, referer: pageUrl },
        responseHeaders: { "content-type": "video/mp4" },
      }),
    ],
  };
}

/** Mixdrop: the player writes MDCore with a protocol-relative MP4 and an HLS manifest, and makes no request yet. */
export function mixdropFixture(id = "mix1"): Fixture {
  const pageUrl = `https://mixdrop.co/e/${id}`;
  const html = `<!doctype html><html><head><title>Fixture Movie</title></head><body>
<script>
MDCore = {
  wurl: "//m1.mxcontent.test/v/${id}.mp4?t=1",
  vurl: "https://m1.mxcontent.test/hls/${id}/master.m3u8?t=2",
  poster: "https://img.mxcontent.test/${id}.jpg"
};
</script>
</body></html>`;
  return { pageUrl, html, title: "Fixture Movie", cookies: "PHPSESSID=fixture", userAgent: UA, requests: [] };
}

/** Mixdrop page whose player config is not readable: only the captured MP4 is left. */
export function mixdropRequestOnlyFixture(id = "mix2"): Fixture {
  const pageUrl = `https://mixdrop.co/e/${id}`;
  return {
    pageUrl,
    html: `<!doctype html><html><head><title>Fixture Movie</title></head><body><div id="player"></div></body></html>`,
    title: "Fixture Movie",
    cookies: "PHPSESSID=fixture",
    userAgent: UA,
    requests: [req(`https://m1.mxcontent.test/v/${id}.mp4?t=9`, 900, pageUrl, { responseHeaders: { "content-type": "video/mp4" } })],
  };
}

/** Vidhide / Filemoon: the player config carries an HLS manifest and an MP4. */
export function vidhideFixture(id = "vh1"): Fixture {
  const pageUrl = `https://vidhide.com/e/${id}`;
  const html = `<!doctype html><html><head><title>Fixture Movie</title></head><body>
<script>
var links = {"hls4":"https://v12.vidhide.test/hls4/${id}/master.m3u8","hls3":"https://v12.vidhide.test/hls3/${id}/master.m3u8","mp4":"https://v12.vidhide.test/dl/${id}.mp4"};
</script>
</body></html>`;
  return { pageUrl, html, title: "Fixture Movie", cookies: "PHPSESSID=fixture", userAgent: UA, requests: [] };
}

/** Vidhide page with only the packed player: the URL comes from the request the player made. */
export function vidhideRequestOnlyFixture(id = "vh2"): Fixture {
  const pageUrl = `https://filemoon.sx/e/${id}`;
  return {
    pageUrl,
    html: `<!doctype html><html><head><title>Fixture Movie</title></head><body><script>eval(function(p,a,c,k,e,d){return p}("junk"))</script></body></html>`,
    title: "Fixture Movie",
    cookies: "PHPSESSID=fixture",
    userAgent: UA,
    requests: [req(`https://v12.vidhide.test/hls/${id}/master.m3u8`, 1100, pageUrl)],
  };
}

/** Build the PickContext a capture would produce. */
export function contextOf(f: Fixture, pageUrl = f.pageUrl): PickContext {
  return {
    pageUrl,
    finalUrl: pageUrl,
    html: f.html,
    title: f.title,
    requests: f.requests,
    userAgent: f.userAgent,
    cookies: f.cookies,
    challenge: "solved",
  };
}
