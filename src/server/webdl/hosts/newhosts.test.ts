/**
 * The six new host families, against saved page markup. The fixtures are the shapes the published extractors document
 * (a JW Player config, a Dean Edwards packed block, a DoodStream pass_md5 page): representative snippets, not downloads.
 */
import { describe, expect, it } from "vitest";
import { findAdapter, adapterForSourceName } from ".";
import { primevidAdapter } from "./primevid";
import { luluvdoAdapter } from "./luluvdo";
import { vidmolyAdapter } from "./vidmoly";
import { vinovoAdapter } from "./vinovo";
import { vidaraAdapter } from "./vidara";
import { streamplayAdapter } from "./streamplay";
import { unpackPacked } from "./players";
import { blockedReason } from "../selftest";
import type { CapturedRequest, HostAdapter, PickContext } from "../types";

const ctx = (html: string, pageUrl: string, requests: CapturedRequest[] = []): PickContext => ({
  pageUrl,
  finalUrl: pageUrl,
  html,
  title: "",
  requests,
  userAgent: "Mozilla/5.0 (fixture)",
  cookies: "PHPSESSID=fixture",
  challenge: "none",
});

const request = (url: string): CapturedRequest => ({
  url,
  method: "GET",
  status: 206,
  resourceType: "media",
  requestHeaders: { Referer: "https://host.test/e/abc", Range: "bytes=0-1" },
  at: 1200,
});

/** A genuine Dean Edwards packed block, built with the packer's own base-N encoding. */
function pack(code: string): string {
  const words = [...new Set(code.match(/[A-Za-z_$][\w$]*/g) ?? [])];
  const dict = words.length ? words : ["x"];
  const a = 62;
  const c = dict.length;
  const enc = (n: number): string => {
    let x = n;
    let s = "";
    do {
      const d = x % a;
      x = Math.floor(x / a);
      s = (d > 35 ? String.fromCharCode(d + 29) : d.toString(36)) + s;
    } while (x > 0);
    return s;
  };
  const payload = code.replace(/[A-Za-z_$][\w$]*/g, (w) => {
    const i = dict.indexOf(w);
    return i < 0 ? w : enc(i);
  });
  return `eval(function(p,a,c,k,e,d){e=function(c){return(c<a?'':e(parseInt(c/a)))+((c=c%a)>35?String.fromCharCode(c+29):c.toString(36))};while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c])}}return p}('${payload}',${a},${c},'${dict.join("|")}'.split('|'),0,{}))`;
}

const jwPage = (file: string) =>
  `<html><head><title>Watch</title></head><body><div id="player"></div>
<script src="/jwplayer.js"></script><script>jwplayer("player").setup({image:"/thumb.jpg",sources:[{file:"${file}",type:"video/mp4"}]});</script>
</body></html>`;

const doodPage = (host: string, code: string) =>
  `<html><head><title>${host}</title></head><body><div class="player"></div>
<script>var dl = "/download"; var pass = "/pass_md5/${code}/${code}token"; var token = "${code}token";</script>
<script>jwplayer("player").setup({sources:[{file:"https://cdn.${host}.test/hls/${code}/master.m3u8"}]});</script>
</body></html>`;

const cloudflare = `<html><head><title>Just a moment...</title></head><body><div id="cf-chl-widget-x"></div>
<p>Verify you are human</p></body></html>`;

describe("the six new adapters", () => {
  it("PrimeVid reads the JW Player file", () => {
    const stream = primevidAdapter.pick(ctx(jwPage("https://cdn.primevid.test/v/abc/master.m3u8"), "https://primevid.to/e/abc"));
    expect(stream?.kind).toBe("hls");
    expect(stream?.url).toBe("https://cdn.primevid.test/v/abc/master.m3u8");
    expect(stream?.headers.Referer).toBe("https://primevid.to/e/abc");
  });

  it("Vidmoly reads its JW config and normalises /embed-<id>.html", () => {
    expect(vidmolyAdapter.pageUrl(new URL("https://vidmoly.me/embed-abc123.html"))).toBe("https://vidmoly.me/embed-abc123.html");
    expect(vidmolyAdapter.pageUrl(new URL("https://vidmoly.me/abc123"))).toBe("https://vidmoly.me/embed-abc123.html");
    const stream = vidmolyAdapter.pick(ctx(jwPage("https://s1.vidmoly.test/hls/abc123/master.m3u8"), "https://vidmoly.me/embed-abc123.html"));
    expect(stream?.url).toBe("https://s1.vidmoly.test/hls/abc123/master.m3u8");
  });

  it("Luluvdo unpacks the packed player and gets the media URL", () => {
    const page = `<html><body><script>${pack('var player=jwplayer("v").setup({sources:[{file:"https://luluvdo.test/v/abc/index.m3u8"}]});')}</script></body></html>`;
    expect(page).toContain("eval(function(p,a,c,k,e,d)");
    expect(unpackPacked(page)).toContain("https://luluvdo.test/v/abc/index.m3u8");
    const stream = luluvdoAdapter.pick(ctx(page, "https://luluvdo.com/e/abc"));
    expect(stream?.kind).toBe("hls");
    expect(stream?.url).toBe("https://luluvdo.test/v/abc/index.m3u8");
  });

  it.each([
    ["vinovo", vinovoAdapter, "https://vinovo.si/e/abc"],
    ["vidara", vidaraAdapter, "https://vidara.to/e/abc"],
    ["streamplay", streamplayAdapter, "https://streamplay.to/e/abc"],
  ])("%s reads the pass_md5 page and the tokenised MP4 the player asked for", (_name, adapter, pageUrl) => {
    const host = new URL(pageUrl).hostname.replace(/\./g, "");
    const html = doodPage(host, "abc");
    const mp4 = `https://cdn.${host}.test/abc123.mp4?token=abc&expiry=1700000000`;
    const stream = adapter.pick(ctx(html, pageUrl, [request(mp4)]));
    expect(stream?.kind).toBe("mp4");
    expect(stream?.url).toBe(mp4);
    expect(stream?.notes.join(" ")).toContain("pass_md5");
  });

  it("an unknown or blocked page fails with one sentence naming the host", () => {
    const blocked = cloudflare;
    for (const [adapter, label] of [
      [vidmolyAdapter, "Vidmoly"],
      [streamplayAdapter, "Streamplay"],
      [primevidAdapter, "PrimeVid"],
    ] as Array<[HostAdapter, string]>) {
      const capture = ctx(blocked, `https://example.test/e/abc`);
      const picked = adapter.pick(capture);
      expect(picked).toBeNull();
      const sentence = blockedReason(
        { ...capture, requests: [], challenge: "unsolved", html: blocked, title: "Just a moment...", log: [], json: [] },
        label,
      );
      expect(sentence).toContain(label);
      expect(sentence.toLowerCase()).toMatch(/challenge|just a moment/);
    }
  });

  it("registers each host in the adapter list and the source-name map", () => {
    for (const url of [
      "https://primevid.to/e/a",
      "https://luluvdo.com/e/a",
      "https://vidmoly.me/embed-a.html",
      "https://vinovo.si/e/a",
      "https://vidara.to/e/a",
      "https://streamplay.to/e/a",
    ]) {
      expect(findAdapter(url)).not.toBeNull();
    }
    expect(adapterForSourceName("PrimeVid A")?.id).toBe("primevid");
    expect(adapterForSourceName("Luluvdoo")?.id).toBe("luluvdo");
    expect(adapterForSourceName("Vidmoly")?.id).toBe("vidmoly");
    expect(adapterForSourceName("Vinovo")?.id).toBe("vinovo");
    expect(adapterForSourceName("Vidara")?.id).toBe("vidara");
    expect(adapterForSourceName("Streamplay")?.id).toBe("streamplay");
  });
});
