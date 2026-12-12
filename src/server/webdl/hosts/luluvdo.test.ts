/**
 * Luluvdoo / Lplaygo: the source lists the host as `luluvdoo.com` (host_id 68) but hands out `lplaygo.com/e/<id>` links, so
 * one adapter has to answer for both. The owner's own sample is `https://lplaygo.com/e/o786oxjyk46z`.
 */
import { describe, expect, it } from "vitest";
import { adapterForSourceName, adapterIds, findAdapter, noAdapterReason } from ".";
import { LULUVDO_DOMAINS, luluvdoAdapter } from "./luluvdo";
import type { CapturedRequest, PickContext } from "../types";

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
  requestHeaders: { Referer: "https://lplaygo.com/e/o786oxjyk46z", Range: "bytes=0-1" },
  at: 1200,
});

describe("Luluvdoo / Lplaygo", () => {
  it("matches the host name the source gives and the link domain it hands out", () => {
    for (const url of [
      "https://lplaygo.com/e/o786oxjyk46z",
      "https://www.lplaygo.com/e/o786oxjyk46z",
      "https://luluvdoo.com/e/o786oxjyk46z",
      "https://luluvdo.com/e/o786oxjyk46z",
      "https://luluvdoo.to/e/abc",
    ]) {
      expect(findAdapter(url)?.id, url).toBe("luluvdo");
    }
    expect(LULUVDO_DOMAINS).toContain("lplaygo.com");
    expect(LULUVDO_DOMAINS).toContain("luluvdoo.com");
    // A different site is not ours, and it says which host it means.
    expect(findAdapter("https://example.com/e/abc")).toBeNull();
    expect(luluvdoAdapter.matches(new URL("https://notlplaygo.com/e/x"))).toBe(false);
  });

  it("normalises a watch URL to the /e/<id> page and leaves a page URL alone", () => {
    expect(luluvdoAdapter.pageUrl(new URL("https://lplaygo.com/o786oxjyk46z"))).toBe("https://lplaygo.com/e/o786oxjyk46z");
    expect(luluvdoAdapter.pageUrl(new URL("https://lplaygo.com/e/o786oxjyk46z"))).toBe("https://lplaygo.com/e/o786oxjyk46z");
    expect(luluvdoAdapter.pageUrl(new URL("https://luluvdoo.com/e/abc/"))).toBe("https://luluvdoo.com/e/abc/");
  });

  it("picks the manifest the player itself asked for", () => {
    const stream = luluvdoAdapter.pick(
      ctx("<html><body>player</body></html>", "https://lplaygo.com/e/o786oxjyk46z", [
        request("https://cdn.lplaygo.com/hls/o786oxjyk46z/master.m3u8"),
      ]),
    );
    expect(stream?.kind).toBe("hls");
    expect(stream?.url).toBe("https://cdn.lplaygo.com/hls/o786oxjyk46z/master.m3u8");
    expect(stream?.host).toBe("luluvdo");
  });

  it("reads the file out of the player config when the player made no request", () => {
    // The packed shape is covered by `newhosts.test.ts`; here the point is that the config is read at all on this host.
    const page = '<script>var player=jwplayer("v").setup({sources:[{file:"https://cdn.luluvdoo.com/v/o786oxjyk46z/index.m3u8"}]});</script>';
    const stream = luluvdoAdapter.pick(ctx(page, "https://luluvdoo.com/e/o786oxjyk46z"));
    expect(stream?.url).toBe("https://cdn.luluvdoo.com/v/o786oxjyk46z/index.m3u8");
    expect(stream?.notes.join(" ")).toContain("manifest URL");
  });

  it("reads a plain MP4 from the page markup", () => {
    const html = '<video src="https://cdn.lplaygo.com/v/o786oxjyk46z/file.mp4"></video>';
    const stream = luluvdoAdapter.pick(ctx(html, "https://lplaygo.com/e/o786oxjyk46z"));
    expect(stream?.kind).toBe("mp4");
    expect(stream?.url).toBe("https://cdn.lplaygo.com/v/o786oxjyk46z/file.mp4");
  });

  it("returns null for a page that is neither a player nor a challenge, and says so", () => {
    const stream = luluvdoAdapter.pick(ctx("<html><body>nothing here</body></html>", "https://lplaygo.com/e/o786oxjyk46z"));
    expect(stream).toBeNull();
    const notes = luluvdoAdapter.pick(ctx("<html><body>nothing</body></html>", "https://lplaygo.com/e/x"))?.notes;
    expect(notes).toBeUndefined();
  });

  it("is found from the names the source uses", () => {
    for (const name of ["Luluvdoo", "luluvdoo.com", "Luluvdo", "lplaygo", "lplaygo.com", "luluvdoocom"]) {
      expect(adapterForSourceName(name)?.id, name).toBe("luluvdo");
    }
    expect(adapterForSourceName("streamplay")?.id).toBe("streamplay");
    expect(adapterForSourceName("somehost.com")).toBeNull();
    expect(adapterIds()).toContain("luluvdo");
    expect(noAdapterReason("somehost.com")).toBe("no adapter for somehost.com");
  });
});
