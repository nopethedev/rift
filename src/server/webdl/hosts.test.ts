import { beforeEach, describe, expect, it } from "vitest";
import { findAdapter } from "./hosts";
import { doodAdapter, buildDoodUrl, doodCode, extractDoodPass } from "./hosts/dood";
import { mixdropAdapter, extractMixdropSources } from "./hosts/mixdrop";
import { streamtapeAdapter, evalConcat, extractStreamtapeLink } from "./hosts/streamtape";
import { vidhideAdapter, extractVidhideSources } from "./hosts/vidhide";
import { voeAdapter, decodeVoePayload, extractVoeSources, rot13 } from "./hosts/voe";
import { forgetDomains, rememberedDomain } from "./domains";
import {
  contextOf,
  doodDFixture,
  doodFixture,
  encodeVoePayload,
  mixdropFixture,
  mixdropRequestOnlyFixture,
  streamtapeFixture,
  streamtapeLinkOnlyFixture,
  vidhideFixture,
  vidhideRequestOnlyFixture,
  voeBrokenFixture,
  voeFixture,
} from "./fixtures";

/** Only one domain answers; the rest fail like a retired mirror (no DNS record). */
function domainFetch(alive: string): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const target = String(input);
    if (!target.startsWith(alive)) {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { cause: { code: "ENOTFOUND" } });
    }
    return new Response("<html><body>player</body></html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
}

describe("adapter matching", () => {
  it("finds the adapter by hostname, including mirrors and subdomains", () => {
    expect(findAdapter("https://voe.sx/e/abc")?.id).toBe("voe");
    expect(findAdapter("https://voe.to/e/abc")?.id).toBe("voe");
    expect(findAdapter("https://streamtape.com/v/abc")?.id).toBe("streamtape");
    expect(findAdapter("https://streamtape.to/e/abc")?.id).toBe("streamtape");
    expect(findAdapter("https://dood.watch/d/abc")?.id).toBe("dood");
    expect(findAdapter("https://d000d.com/e/abc")?.id).toBe("dood");
    expect(findAdapter("https://doods.pro/d/abc")?.id).toBe("dood");
    expect(findAdapter("https://doodstream.com/e/abc")?.id).toBe("dood");
    expect(findAdapter("https://my3cloud.com/e/abc")?.id).toBe("dood");
    expect(findAdapter("https://mixdrop.co/e/abc")?.id).toBe("mixdrop");
    expect(findAdapter("https://mixdrop.ag/e/abc")?.id).toBe("mixdrop");
    expect(findAdapter("https://vidhide.com/e/abc")?.id).toBe("vidhide");
    expect(findAdapter("https://filemoon.sx/e/abc")?.id).toBe("vidhide");
    expect(findAdapter("https://player.voe.sx/e/abc")?.id).toBe("voe");
    expect(findAdapter("https://example.com/e/abc")).toBeNull();
    expect(findAdapter("https://notstreamtape.com/v/1")).toBeNull();
    expect(findAdapter("nonsense")).toBeNull();
  });

  it("normalises watch URLs to the page that holds the player", () => {
    expect(voeAdapter.pageUrl(new URL("https://voe.sx/abc123"))).toBe("https://voe.sx/e/abc123");
    expect(voeAdapter.pageUrl(new URL("https://voe.sx/e/abc123"))).toBe("https://voe.sx/e/abc123");
    expect(streamtapeAdapter.pageUrl(new URL("https://streamtape.com/e/xyz"))).toBe("https://streamtape.com/v/xyz");
    expect(streamtapeAdapter.pageUrl(new URL("https://streamtape.com/v/xyz"))).toBe("https://streamtape.com/v/xyz");
    expect(doodAdapter.pageUrl(new URL("https://dood.to/d/xyz"))).toBe("https://dood.to/e/xyz");
    expect(doodAdapter.pageUrl(new URL("https://dood.to/e/xyz"))).toBe("https://dood.to/e/xyz");
    expect(vidhideAdapter.pageUrl(new URL("https://filemoon.sx/d/xyz"))).toBe("https://filemoon.sx/e/xyz");
    expect(mixdropAdapter.pageUrl(new URL("https://mixdrop.co/xyz"))).toBe("https://mixdrop.co/e/xyz");
    expect(doodCode(new URL("https://dood.wf/d/abc123"))).toBe("abc123");
    expect(doodCode(new URL("https://dood.wf/e/abc123"))).toBe("abc123");
    expect(doodCode(new URL("https://dood.wf/"))).toBeNull();
  });
});

describe("Voe", () => {
  it("decodes the page payload (rot13 -> junk strip -> base64 -> shift -> reverse -> base64 -> JSON)", () => {
    const payload = { source: "https://cdn.test/master.m3u8?t=1", direct_access_url: "https://cdn.test/a.mp4", video_height: 1080 };
    expect(decodeVoePayload(encodeVoePayload(payload))).toEqual(payload);
    expect(rot13(rot13("Hello"))).toBe("Hello");
  });

  it("extracts the HLS master and the MP4 URL from the page", () => {
    const f = voeFixture("abc");
    const s = extractVoeSources(f.html);
    expect(s.hls).toEqual(["https://delivery.voe.test/hls/abc/master.m3u8?token=abc123"]);
    expect(s.mp4).toEqual(["https://delivery.voe.test/mp4/abc/video.mp4?token=abc123"]);
  });

  it("picks the HLS master and carries the replay headers", () => {
    const f = voeFixture();
    const stream = voeAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ host: "voe", kind: "hls", masterUrl: "https://delivery.voe.test/hls/fixture1/master.m3u8?token=abc123" });
    expect(stream?.headers).toMatchObject({ Referer: "https://voe.sx/e/fixture1", Origin: "https://voe.sx", Cookie: "cf_clearance=fixture; __cf_bm=1" });
    expect(stream?.notes[0]).toMatch(/decoded the page payload/);
  });

  it("falls back to the captured master when the payload does not decode", () => {
    const f = voeBrokenFixture();
    const stream = voeAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ kind: "hls", masterUrl: "https://delivery.voe.test/hls/fixture2/master.m3u8?token=zzz" });
    expect(stream?.headers.Referer).toBe("https://voe.sx/e/fixture2");
  });

  it("returns null when neither the page nor the network has anything", () => {
    const f = voeBrokenFixture();
    expect(voeAdapter.pick({ ...contextOf(f), requests: [] })).toBeNull();
  });
});

describe("Streamtape", () => {
  it("evaluates the robotlink concatenation with substring/slice", () => {
    // JS substring: ('xxx&token=ABC').substring(3) === '&token=ABC'
    expect(evalConcat("'//h/get_video?id=1' + ('xxx&token=ABC').substring(3)")).toBe("//h/get_video?id=1&token=ABC");
    expect(evalConcat("('abcdef').slice(1, 3) + '/x'")).toBe("bc/x");
    expect(evalConcat("window.location.href")).toBeNull();
  });

  it("decodes the signed /get_video path from the page", () => {
    const link = extractStreamtapeLink(streamtapeFixture("abc123").html);
    expect(link).toBe("//streamtape.test/get_video?id=abc123&expires=1700000000&token=SECRETTOKEN");
  });

  it("prefers the CDN MP4 the player fetched, with the page as Referer", () => {
    const f = streamtapeFixture();
    const stream = streamtapeAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ kind: "mp4", url: expect.stringContaining("tapecontent.test/get_video.mp4") });
    expect(stream?.headers.Referer).toBe("https://streamtape.com/v/abc123");
  });

  it("builds an absolute /get_video URL when nothing was captured", () => {
    const f = streamtapeLinkOnlyFixture();
    const stream = streamtapeAdapter.pick(contextOf(f));
    expect(stream?.url).toBe("https://streamtape.test/get_video?id=abc123&expires=1700000000&token=SECRETTOKEN");
    expect(stream?.headers).toMatchObject({ Referer: "https://streamtape.com/v/abc123", Origin: "https://streamtape.com" });
  });
});

describe("DoodStream", () => {
  beforeEach(() => forgetDomains());

  it("accepts a /d/ code and keeps the same code for /e/", () => {
    const f = doodDFixture();
    expect(doodAdapter.pageUrl(new URL("https://dood.wf/d/dshort1"))).toBe("https://dood.wf/e/dshort1");
    const stream = doodAdapter.pick(contextOf(f));
    expect(stream?.url).toBe("https://cloud.doodcdn.test/pass/deadbeefcafe/ABCDEFGHIJ?token=tokD&expiry=1700000000000");
  });

  it("uses a live mirror when the pasted domain is dead, and remembers it", async () => {
    const hit = await doodAdapter.resolvePageUrl!(new URL("https://dood.to/d/abc123"), { fetchImpl: domainFetch("https://dood.wf") });
    expect(hit?.pageUrl).toBe("https://dood.wf/e/abc123");
    expect(hit?.notes[0]).toMatch(/dood\.to: ENOTFOUND/);
    expect(hit?.notes.join(" ")).toMatch(/dood\.wf: HTTP 200/);
    expect(rememberedDomain("dood")).toBe("https://dood.wf");
  });

  it("follows the redirect chain dood.to → doodstream.com → my3cloud.com", async () => {
    const chainFetch = (async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target === "https://dood.to/e/abc123") return new Response("", { status: 301, headers: { location: "https://doodstream.com/e/abc123" } });
      if (target === "https://doodstream.com/e/abc123") return new Response("", { status: 302, headers: { location: "https://my3cloud.com/e/abc123" } });
      if (target === "https://my3cloud.com/e/abc123") return new Response("<html>player</html>", { status: 200 });
      return new Response("blocked", { status: 403 });
    }) as typeof fetch;
    const hit = await doodAdapter.resolvePageUrl!(new URL("https://dood.to/e/abc123"), { fetchImpl: chainFetch });
    expect(hit?.pageUrl).toBe("https://my3cloud.com/e/abc123");
    expect(hit?.notes.join(" ")).toMatch(/dood\.to: HTTP 301 → doodstream\.com/);
    expect(hit?.notes.join(" ")).toMatch(/doodstream\.com: HTTP 302 → my3cloud\.com/);
    expect(rememberedDomain("dood")).toBe("https://dood.to");
  });

  it("lists the domains it would try, with the pasted one first", () => {
    const choices = doodAdapter.domainChoices!(new URL("https://dood.to/d/abc123"));
    expect(choices[0]).toBe("dood.to");
    expect(choices).toContain("dood.wf");
    expect(choices).toContain("d0000d.com");
    expect(choices).toContain("ds2play.com");
  });

  it("stops at a 404 (the domain answers, the video is gone)", async () => {
    const fetch404 = (async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
    const hit = await doodAdapter.resolvePageUrl!(new URL("https://dood.to/e/abc123"), { fetchImpl: fetch404 });
    expect(hit?.notes[0]).toMatch(/HTTP 404/);
  });

  it("keeps the pasted page and says so when no mirror answers", async () => {
    const dead = (async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { cause: { code: "ENOTFOUND" } });
    }) as unknown as typeof fetch;
    const hit = await doodAdapter.resolvePageUrl!(new URL("https://dood.to/e/abc123"), { fetchImpl: dead });
    expect(hit?.pageUrl).toBe("https://dood.to/e/abc123");
    expect(hit?.notes.join(" ")).toMatch(/no DoodStream mirror answered/);
  });

  it("reads the pass_md5 handshake from the page", () => {
    const pass = extractDoodPass(doodFixture("hash1", "tok1").html, "https://dood.test/e/fixture9");
    expect(pass).toEqual({ url: "https://dood.test/pass_md5/hash1/tok1", token: "tok1" });
    expect(extractDoodPass("<html>nothing</html>", "https://dood.test/e/1")).toBeNull();
  });

  it("assembles the tokenised CDN URL", () => {
    expect(buildDoodUrl("https://cdn.test/pass/", "tok1", "ABCDEFGHIJ", 1700000000000)).toBe(
      "https://cdn.test/pass/ABCDEFGHIJ?token=tok1&expiry=1700000000000",
    );
  });

  it("picks the tokenised MP4 the player requested", () => {
    const f = doodFixture();
    const stream = doodAdapter.pick(contextOf(f));
    expect(stream?.url).toBe("https://cloud.doodcdn.test/pass/ABCDEFGHIJ?token=tok123&expiry=1700000000000");
    expect(stream?.headers.Referer).toBe("https://dood.test/e/fixture9");
    expect(stream?.notes.join(" ")).toMatch(/pass_md5/);
  });

  it("returns null when the player never asked for the file", () => {
    const f = doodFixture();
    expect(doodAdapter.pick({ ...contextOf(f), requests: [] })).toBeNull();
  });
});

describe("Mixdrop", () => {
  it("reads the MDCore block, protocol-relative fields included", () => {
    const f = mixdropFixture();
    const sources = extractMixdropSources(f.html);
    expect(sources.mp4).toEqual(["https://m1.mxcontent.test/v/mix1.mp4?t=1"]);
    expect(sources.hls).toEqual(["https://m1.mxcontent.test/hls/mix1/master.m3u8?t=2"]);
  });

  it("prefers the manifest and carries the page as Referer", () => {
    const f = mixdropFixture();
    const stream = mixdropAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ host: "mixdrop", kind: "hls", masterUrl: "https://m1.mxcontent.test/hls/mix1/master.m3u8?t=2" });
    expect(stream?.headers).toMatchObject({ Referer: "https://mixdrop.co/e/mix1", Origin: "https://mixdrop.co" });
    expect(stream?.notes[0]).toMatch(/MDCore/);
  });

  it("uses the MP4 the player requested when the page has no config", () => {
    const f = mixdropRequestOnlyFixture();
    const stream = mixdropAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ kind: "mp4", url: "https://m1.mxcontent.test/v/mix2.mp4?t=9" });
  });

  it("returns null when there is nothing to use", () => {
    expect(mixdropAdapter.pick({ ...contextOf(mixdropRequestOnlyFixture()), requests: [] })).toBeNull();
  });
});

describe("Vidhide / Filemoon", () => {
  it("reads the player config (hls4 before hls3 before mp4)", () => {
    const f = vidhideFixture();
    const sources = extractVidhideSources(f.html);
    expect(sources.hls).toEqual(["https://v12.vidhide.test/hls4/vh1/master.m3u8", "https://v12.vidhide.test/hls3/vh1/master.m3u8"]);
    expect(sources.mp4).toEqual(["https://v12.vidhide.test/dl/vh1.mp4"]);
  });

  it("picks the first manifest and carries the replay headers", () => {
    const f = vidhideFixture();
    const stream = vidhideAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ host: "vidhide", kind: "hls", masterUrl: "https://v12.vidhide.test/hls4/vh1/master.m3u8" });
    expect(stream?.headers.Referer).toBe("https://vidhide.com/e/vh1");
  });

  it("uses the captured manifest when the player is packed", () => {
    const f = vidhideRequestOnlyFixture();
    const stream = vidhideAdapter.pick(contextOf(f));
    expect(stream).toMatchObject({ kind: "hls", masterUrl: "https://v12.vidhide.test/hls/vh2/master.m3u8" });
  });

  it("returns null when the packed player made no request", () => {
    expect(vidhideAdapter.pick({ ...contextOf(vidhideRequestOnlyFixture()), requests: [] })).toBeNull();
  });
});
