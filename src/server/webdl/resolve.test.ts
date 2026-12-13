import { describe, expect, it } from "vitest";
import { assertPublicUrl, resolveHostUrl } from "./resolve";
import { WebdlError } from "./types";
import { LIVE_PLAYLIST, MASTER_PLAYLIST, MEDIA_PLAYLIST, UA, doodFixture, streamtapeFixture, streamtapeLinkOnlyFixture, voeBrokenFixture, voeFixture } from "./fixtures";
import { forgetDomains } from "./domains";
import { memoryStore } from "./cache";
import type { CaptureResult } from "./engine";

function captureOf(f: ReturnType<typeof voeFixture>): CaptureResult {
  return {
    finalUrl: f.pageUrl,
    title: f.title,
    html: f.html,
    requests: f.requests,
    userAgent: f.userAgent,
    cookies: f.cookies,
    challenge: "solved",
    log: [],
    json: [],
  };
}

/** Serves the master for "master.m3u8" and the media playlist otherwise. */
function fakeFetch(master = MASTER_PLAYLIST, media = MEDIA_PLAYLIST): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.includes("master") ? master : media;
    if (url === "https://cdn.test/denied.m3u8") return new Response("nope", { status: 403 });
    return new Response(body, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
  }) as typeof fetch;
}

describe("resolveHostUrl", () => {
  it("resolves a Voe page to the best HLS variant, with the replay headers", async () => {
    const f = voeFixture();
    const { stream, capture } = await resolveHostUrl("https://voe.sx/fixture1", {
      capture: async () => captureOf(f),
      fetchImpl: fakeFetch(),
    });
    expect(capture.challenge).toBe("solved");
    expect(stream.masterUrl).toBe("https://delivery.voe.test/hls/fixture1/master.m3u8?token=abc123");
    expect(stream.url).toBe("https://delivery.voe.test/hls/fixture1/1080/index.m3u8");
    expect(stream.variants).toHaveLength(3);
    expect(stream.durationSec).toBe(14.5);
    expect(stream.live).toBe(false);
    expect(stream.headers).toMatchObject({ Referer: "https://voe.sx/e/fixture1" });
    expect(stream.notes.join(" ")).toMatch(/picked 1920x1080/);
  });

  it("flags a live playlist", async () => {
    const f = voeFixture();
    const { stream } = await resolveHostUrl("https://voe.sx/e/fixture1", {
      capture: async () => captureOf(f),
      fetchImpl: fakeFetch(MASTER_PLAYLIST, LIVE_PLAYLIST),
    });
    expect(stream.live).toBe(true);
  });

  it("keeps the captured master URL when the manifest cannot be read", async () => {
    const f = voeBrokenFixture();
    const { stream } = await resolveHostUrl("https://voe.sx/e/fixture2", {
      capture: async () => captureOf({ ...f, requests: [{ ...f.requests[0], url: "https://cdn.test/denied.m3u8", body: undefined }] }),
      fetchImpl: fakeFetch(),
    });
    expect(stream.url).toBe("https://cdn.test/denied.m3u8");
    expect(stream.notes.join(" ")).toMatch(/could not read the master manifest/);
  });

  it("returns a direct MP4 for Streamtape", async () => {
    const f = streamtapeFixture();
    const { stream } = await resolveHostUrl("https://streamtape.com/e/abc123", { capture: async () => captureOf(f), fetchImpl: fakeFetch() });
    expect(stream.kind).toBe("mp4");
    expect(stream.url).toContain("tapecontent.test");
    expect(stream.headers.Referer).toBe("https://streamtape.com/v/abc123");
  });

  it("keeps the source link cookies and UA in the stored replay headers", async () => {
    const store = memoryStore();
    const f = streamtapeFixture();
    const { stream } = await resolveHostUrl("https://streamtape.com/e/abc123", {
      capture: async () => captureOf(f),
      fetchImpl: fakeFetch(),
      store,
      linkSession: { cookies: "cf_clearance=xyz", userAgent: "UA-from-the-link-page" },
    });
    expect(stream.headers.Cookie).toContain("PHPSESSID=fixture");
    expect(stream.headers.Cookie).toContain("cf_clearance=xyz");
    const row = (await store.list()).find((r) => r.key.startsWith("link:"));
    expect(row).toBeTruthy();
    const stored = JSON.parse(row!.value) as { stream: { headers: Record<string, string> } };
    expect(stored.stream.headers.Cookie).toContain("cf_clearance=xyz");
  });

  it("explains a capture with no stream and an unsolved challenge", async () => {
    const f = voeBrokenFixture();
    const err = await resolveHostUrl("https://voe.sx/e/fixture2", {
      capture: async () => ({ ...captureOf({ ...f, requests: [] }), challenge: "unsolved", finalUrl: "https://voe.sx/e/fixture2" }),
      fetchImpl: fakeFetch(),
    }).catch((e) => e as WebdlError);
    expect(err).toBeInstanceOf(WebdlError);
    expect((err as WebdlError).status).toBe(502);
    expect((err as WebdlError).message).toMatch(/challenge page was never passed/);
  });

  it("sends a host with no adapter to the generic engine, and keeps the scheme and address guards", async () => {
    // A host with no adapter is no longer refused: the generic engine reads its session and says what it saw.
    const err = await resolveHostUrl("https://example.com/e/1", {
      store: memoryStore(),
      capture: async () =>
        ({
          finalUrl: "https://example.com/e/1",
          title: "Example",
          html: "<html><body>no player</body></html>",
          requests: [],
          userAgent: UA,
        }) as unknown as CaptureResult,
    }).catch((e) => e as WebdlError);
    expect(err).toBeInstanceOf(WebdlError);
    expect((err as WebdlError).status).toBe(502);
    expect((err as WebdlError).message).toContain("generic engine: the page made no request at all");
    expect(() => assertPublicUrl("file:///etc/passwd")).toThrow(/http/i);
    expect(() => assertPublicUrl("http://127.0.0.1/x")).toThrow(/private/i);
    expect(() => assertPublicUrl("http://192.168.1.10/x")).toThrow(/private/i);
    expect(() => assertPublicUrl("not a url")).toThrow(/valid URL/);
  });
});

describe("rotating host domains", () => {
  it("opens the live mirror when the pasted DoodStream domain is dead", async () => {
    forgetDomains();
    const f = doodFixture();
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.startsWith("https://dood.to")) throw Object.assign(new Error("ENOTFOUND"), { cause: { code: "ENOTFOUND" } });
      if (target.includes("/pass_md5")) return new Response("https://cloud.doodcdn.test/pass/", { status: 200 });
      if (/master|index/.test(target)) return new Response(MASTER_PLAYLIST, { status: 200 });
      if (target.includes(".m3u8")) return new Response(MEDIA_PLAYLIST, { status: 200 });
      return new Response("<html>player</html>", { status: 200 });
    }) as typeof fetch;

    const { stream } = await resolveHostUrl("https://dood.to/d/fixture9", {
      capture: async (pageUrl) => {
        seen.push(pageUrl);
        return captureOf(f);
      },
      fetchImpl,
    });

    expect(seen[0]).toBe("https://dood.wf/e/fixture9");
    expect(stream.pageUrl).toBe("https://dood.wf/e/fixture9");
    expect(stream.kind).toBe("mp4");
    expect(stream.notes.join(" ")).toMatch(/dood\.to: ENOTFOUND/);
  });
});

describe("operator knows only the page URL", () => {
  it("finds the file on a page that never shows it in the HTML", async () => {
    // The operator pastes only a page URL. No stream link, token or header is known up front: the page builds the link at
    // runtime and the adapter has to read the request the player made.
    const f = streamtapeFixture();
    expect(f.html).not.toContain("tapecontent");
    const { stream } = await resolveHostUrl("https://streamtape.com/e/abc123", {
      capture: async () => captureOf(f),
      fetchImpl: fakeFetch(),
    });
    expect(stream.kind).toBe("mp4");
    expect(stream.url).toContain("tapecontent.test/get_video.mp4");
    expect(stream.notes.join(" ")).toMatch(/tapecontent/);
  });

  it("builds the link from the page script when no request was captured yet", async () => {
    // Only the page HTML is available (the player had not started). The adapter still returns a stream.
    const f = streamtapeLinkOnlyFixture();
    expect(f.requests).toHaveLength(0);
    const { stream } = await resolveHostUrl("https://streamtape.com/e/abc123", {
      capture: async () => captureOf(f),
      fetchImpl: fakeFetch(),
    });
    expect(stream.kind).toBe("mp4");
    expect(stream.url).toBe("https://streamtape.test/get_video?id=abc123&expires=1700000000&token=SECRETTOKEN");
    expect(stream.headers.Referer).toBe("https://streamtape.com/v/abc123");
  });

  it("finds the HLS master from the captured traffic when the HTML has no payload", async () => {
    const f = voeBrokenFixture();
    const { stream } = await resolveHostUrl("https://voe.sx/e/fixture2", {
      capture: async () => captureOf(f),
      fetchImpl: fakeFetch(),
    });
    expect(stream.kind).toBe("hls");
    expect(stream.masterUrl).toBe("https://delivery.voe.test/hls/fixture2/master.m3u8?token=zzz");
    expect(stream.headers.Cookie).toContain("cf_clearance");
  });
});

describe("fixtures", () => {
  it("carry a browser user agent and cookies to replay", () => {
    const f = voeFixture();
    expect(f.userAgent).toBe(UA);
    expect(typeof f.cookies).toBe("string");
  });
});
