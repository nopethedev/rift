import { describe, expect, it } from "vitest";
import { findAdapter } from "./hosts";
import { doodAdapter, buildDoodUrl, extractDoodPass } from "./hosts/dood";
import { streamtapeAdapter, evalConcat, extractStreamtapeLink } from "./hosts/streamtape";
import { voeAdapter, decodeVoePayload, extractVoeSources, rot13 } from "./hosts/voe";
import {
  contextOf,
  doodFixture,
  encodeVoePayload,
  streamtapeFixture,
  streamtapeLinkOnlyFixture,
  voeBrokenFixture,
  voeFixture,
} from "./fixtures";

describe("adapter matching", () => {
  it("finds the adapter by hostname, including mirrors and subdomains", () => {
    expect(findAdapter("https://voe.sx/e/abc")?.id).toBe("voe");
    expect(findAdapter("https://voe.to/e/abc")?.id).toBe("voe");
    expect(findAdapter("https://streamtape.com/v/abc")?.id).toBe("streamtape");
    expect(findAdapter("https://streamtape.to/e/abc")?.id).toBe("streamtape");
    expect(findAdapter("https://dood.watch/d/abc")?.id).toBe("dood");
    expect(findAdapter("https://d000d.com/e/abc")?.id).toBe("dood");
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
