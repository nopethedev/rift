import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { embedHostLink, embedSourceOn, primesrcEmbedUrl, primesrcProvider, primesrcLinkUrl, primesrcSearchUrl } from "./primesrc";
import { isChallengeBody } from "./types";
import { CHALLENGE_HTML, MOVIE_LINK, MOVIE_SEARCH, SOURCE_BASE, TV_LINK, TV_SEARCH, fakeJsonFetch, ok } from "./fixtures";
import { mapSourceServers, adapterForSourceName } from "../hosts";

const movieSearchUrl = `${SOURCE_BASE}/s?imdb=tt0110357&type=movie`;
const movieLinkUrl = `${SOURCE_BASE}/l?key=_ot5l`;
const tvSearchUrl = `${SOURCE_BASE}/s?tmdb=32726&type=tv&season=1&episode=1`;
const tvLinkUrl = `${SOURCE_BASE}/l?key=wKBWM`;

describe("PrimeSrc provider", () => {
  const previous = process.env.WEB_DL_SOURCE_URL;
  const previousCatalogue = process.env.WEB_DL_CATALOGUE_URL;
  const previousEmbed = process.env.WEB_DL_SOURCE_EMBED;
  beforeEach(() => {
    process.env.WEB_DL_SOURCE_URL = SOURCE_BASE;
    process.env.WEB_DL_CATALOGUE_URL = "https://primewire.channel";
    delete process.env.WEB_DL_SOURCE_ROUTE;
    delete process.env.WEB_DL_SOURCE_EMBED;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.WEB_DL_SOURCE_URL;
    else process.env.WEB_DL_SOURCE_URL = previous;
    if (previousCatalogue === undefined) delete process.env.WEB_DL_CATALOGUE_URL;
    else process.env.WEB_DL_CATALOGUE_URL = previousCatalogue;
    if (previousEmbed === undefined) delete process.env.WEB_DL_SOURCE_EMBED;
    else process.env.WEB_DL_SOURCE_EMBED = previousEmbed;
  });

  it("looks a movie up by IMDb id and reads the servers", async () => {
    const fetchJson = fakeJsonFetch({ [movieSearchUrl]: ok(MOVIE_SEARCH), [movieLinkUrl]: ok(MOVIE_LINK) });
    const servers = await primesrcProvider.lookup({ type: "movie", imdbId: "tt0110357" }, { fetchJson });
    expect(servers).toHaveLength(2);
    expect(servers[0]).toEqual({
      name: "Voe",
      key: "_ot5l",
      quality: null,
      fileName: "The.Lion.King.1994.BluRay.720p.x264.YIFY.mp4",
      fileSize: "501.7 MB",
    });
    expect(servers[1].name).toBe("Streamtape");
  });

  it("looks an episode up by TMDb id with season and episode", async () => {
    const fetchJson = fakeJsonFetch({ [tvSearchUrl]: ok(TV_SEARCH), [tvLinkUrl]: ok(TV_LINK) });
    const servers = await primesrcProvider.lookup({ type: "tv", tmdbId: 32726, season: 1, episode: 1 }, { fetchJson });
    // The row without a key is dropped, the rest is kept.
    expect(servers.map((s) => s.name)).toEqual(["Filemoon", "Streamplay", "Voe"]);
    expect(servers.every((s) => s.key.length > 0)).toBe(true);

    const link = await primesrcProvider.link("wKBWM", { fetchJson });
    expect(link).toEqual({ link: "https://filemoon.sx/e/wkbmw1", host: "filemoon.sx", hostId: 51 });
  });

  it("asks an episode by TMDb show id, season and episode, then resolves its key", async () => {
    // Season 2, episode 3 of a real multi-season show: the season and episode from the request travel with the id.
    const season2 = { type: "tv" as const, tmdbId: 1399, season: 2, episode: 3 };
    const url = `${SOURCE_BASE}/s?tmdb=1399&type=tv&season=2&episode=3`;
    const fetchJson = fakeJsonFetch({ [url]: ok(TV_SEARCH), [tvLinkUrl]: ok(TV_LINK) });
    const servers = await primesrcProvider.lookup(season2, { fetchJson });
    expect(servers.map((s) => s.name)).toEqual(["Filemoon", "Streamplay", "Voe"]);
    const link = await primesrcProvider.link("wKBWM", { fetchJson });
    expect(link.link).toBe("https://filemoon.sx/e/wkbmw1");
  });

  it("builds the documented URLs, and only from what it was given", () => {
    expect(primesrcSearchUrl({ type: "movie", imdbId: "tt0110357" })).toBe(movieSearchUrl);
    expect(primesrcSearchUrl({ type: "tv", tmdbId: 32726, season: 1, episode: 1 })).toBe(tvSearchUrl);
    expect(primesrcSearchUrl({ type: "movie", tmdbId: 8587 })).toBe(`${SOURCE_BASE}/s?tmdb=8587&type=movie`);
    // An episode is asked by the TMDb show id even when an IMDb id came along: that is the documented shape.
    expect(primesrcSearchUrl({ type: "tv", imdbId: "tt0944947", tmdbId: 1399, season: 2, episode: 3 })).toBe(
      `${SOURCE_BASE}/s?tmdb=1399&type=tv&season=2&episode=3`,
    );
    expect(primesrcLinkUrl("_ot5l")).toBe(movieLinkUrl);
    expect(() => primesrcSearchUrl({ type: "movie" })).toThrow(/TMDb or IMDb id/);
  });

  it("never parses a Cloudflare challenge page as JSON", async () => {
    expect(isChallengeBody(CHALLENGE_HTML, 403)).toBe(true);
    const fetchJson = fakeJsonFetch({
      [movieSearchUrl]: { status: 403, body: CHALLENGE_HTML, contentType: "text/html" },
    });
    const error = (await primesrcProvider.lookup({ type: "movie", imdbId: "tt0110357" }, { fetchJson }).catch((e: unknown) => e)) as Error & { code?: string };
    // A challenge page is named as one, with the endpoint (key masked) and the status, never a JSON error.
    expect(error.message).toContain("cloudflare challenge on the source endpoint — click to clear");
    expect(error.message).toContain("HTTP 403");
    expect(error.message).toContain("/api/v1/s?imdb=tt0110357&type=movie");
    expect(error.code).toBe("source-challenge");
  });

  it("says which URL failed and the browser's cause when the request gets no HTTP answer", async () => {
    const fetchJson = fakeJsonFetch({
      [movieSearchUrl]: { status: 0, body: "TypeError: Network error when attempting to fetch resource." },
    });
    const error = (await primesrcProvider.lookup({ type: "movie", imdbId: "tt0110357" }, { fetchJson }).catch((e: unknown) => e)) as Error & {
      code?: string;
    };
    expect(error.code).toBe("source-bad-json");
    expect(error.message).toContain("could not reach the source endpoint");
    expect(error.message).toContain(movieSearchUrl);
    expect(error.message).toContain("Network error when attempting to fetch resource.");
    expect(error.message).not.toContain("HTTP 0");
    expect(error.message).not.toContain("no content type");
  });

  it("reports a non-JSON answer that is not a challenge", async () => {
    const fetchJson = fakeJsonFetch({ [movieSearchUrl]: { status: 500, body: "upstream exploded" } });
    const error = (await primesrcProvider.lookup({ type: "movie", imdbId: "tt0110357" }, { fetchJson }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-bad-json");
  });

  it("rejects a link answer without a host page", async () => {
    const fetchJson = fakeJsonFetch({ [movieLinkUrl]: ok(JSON.stringify({ link: "", host: null })) });
    await expect(primesrcProvider.link("_ot5l", { fetchJson })).rejects.toMatchObject({ code: "source-no-link" });
  });

  it("reads the bare array the real link endpoint sends now", async () => {
    // The owner's own answer, verbatim.
    const body = '[{"link":"https://lplaygo.com/e/o786oxjyk46z","host":"luluvdoo.com","host_id":68}]';
    const fetchJson = fakeJsonFetch({ [movieLinkUrl]: ok(body) });
    const link = await primesrcProvider.link("_ot5l", { fetchJson });
    expect(link.link).toBe("https://lplaygo.com/e/o786oxjyk46z");
    expect(link.host).toBe("luluvdoo.com");
    expect(link.hostId).toBe(68);
  });

  it("reads a JSON body even when the content type is not application/json", async () => {
    const body = '[{"link":"https://lplaygo.com/e/o786oxjyk46z","host":"luluvdoo.com","host_id":68}]';
    const fetchJson = fakeJsonFetch({ [movieLinkUrl]: { status: 200, body, contentType: "text/plain" } });
    expect((await primesrcProvider.link("_ot5l", { fetchJson })).link).toBe("https://lplaygo.com/e/o786oxjyk46z");

    const asHtml = fakeJsonFetch({ [movieLinkUrl]: { status: 200, body, contentType: "text/html; charset=utf-8" } });
    expect((await primesrcProvider.link("_ot5l", { fetchJson: asHtml })).host).toBe("luluvdoo.com");
  });

  it("uses the first link of a longer array and keeps its host", async () => {
    const body = JSON.stringify([
      { link: "https://lplaygo.com/e/first", host: "luluvdoo.com", host_id: 68 },
      { link: "https://lplaygo.com/e/second", host: "luluvdoo.com", host_id: 68 },
    ]);
    const link = await primesrcProvider.link("_ot5l", { fetchJson: fakeJsonFetch({ [movieLinkUrl]: ok(body) }) });
    expect(link.link).toBe("https://lplaygo.com/e/first");
  });

  it("says what came back when the answer is not JSON", async () => {
    const html = "<html><body>maintenance window, try later</body></html>";
    const fetchJson = fakeJsonFetch({
      [movieLinkUrl]: { status: 200, body: html, contentType: "text/html; charset=utf-8" },
    });
    const error = (await primesrcProvider.link("_ot5l", { fetchJson }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.message).toContain("text/html");
    expect(error.message).toContain("maintenance window");
    expect(error.code).toBe("source-challenge");

    const plain = fakeJsonFetch({ [movieLinkUrl]: { status: 502, body: "upstream exploded today" } });
    const second = (await primesrcProvider.link("_ot5l", { fetchJson: plain }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(second.message).toContain("no content type");
    expect(second.message).toContain("upstream exploded today");
    expect(second.code).toBe("source-bad-json");
  });

  it("calls an empty array an empty answer, not a crash", async () => {
    const fetchJson = fakeJsonFetch({ [movieLinkUrl]: ok("[]") });
    const error = (await primesrcProvider.link("_ot5l", { fetchJson }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-no-link");
    expect(error.message).toMatch(/no host page/);
  });

  it("reads a bare array of server rows from the search call too", async () => {
    const body = JSON.stringify([{ name: "Voe", key: "k1", quality: "1080p" }]);
    const servers = await primesrcProvider.lookup({ type: "movie", imdbId: "tt0110357" }, { fetchJson: fakeJsonFetch({ [movieSearchUrl]: ok(body) }) });
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: "Voe", key: "k1", quality: "1080p" });
  });

  it("builds the embed page from the title ids and the server name", () => {
    expect(primesrcEmbedUrl({ type: "movie", tmdbId: 122 }, "Voe", "https://primewire.channel")).toBe(
      "https://primewire.channel/embed/movie?type=movie&tmdb=122&serverOrder=Voe",
    );
    expect(primesrcEmbedUrl({ type: "tv", tmdbId: 1399, season: 2, episode: 3 }, "Filemoon", "https://primewire.channel/")).toBe(
      "https://primewire.channel/embed/tv?type=tv&tmdb=1399&season=2&episode=3&serverOrder=Filemoon",
    );
    expect(primesrcEmbedUrl({ type: "movie", imdbId: "tt0110357" }, undefined, "https://primewire.channel")).toBe(
      "https://primewire.channel/embed/movie?type=movie&imdb=tt0110357",
    );
    expect(() => primesrcEmbedUrl({ type: "tv" })).toThrow(/TMDb or IMDb id/);
  });

  it("leaves the embed off by default and asks the link endpoint first", async () => {
    expect(embedSourceOn()).toBe(false);
    expect(embedSourceOn("off")).toBe(false);
    expect(embedSourceOn("on")).toBe(true);
    const embedPage = vi.fn(async () => null);
    const fetchJson = vi.fn(fakeJsonFetch({ [movieLinkUrl]: ok(MOVIE_LINK) }));
    const link = await primesrcProvider.link("_ot5l", {
      query: { type: "movie", imdbId: "tt0110357" },
      serverName: "Voe",
      embedPage,
      fetchJson,
    });
    expect(embedPage).not.toHaveBeenCalled();
    expect(fetchJson).toHaveBeenCalledWith(movieLinkUrl);
    expect(link.link).toBe("https://voe.sx/e/t3isw0ddjm9v");
  });

  it("prefers the host iframe from the embed page when WEB_DL_SOURCE_EMBED=on", async () => {
    process.env.WEB_DL_SOURCE_EMBED = "on";
    const embedUrls: string[] = [];
    const fetchJson = vi.fn(fakeJsonFetch({ [movieLinkUrl]: ok(MOVIE_LINK) }));
    const link = await primesrcProvider.link("_ot5l", {
      query: { type: "movie", imdbId: "tt0110357" },
      serverName: "Voe",
      embedPage: async (url) => {
        embedUrls.push(url);
        return {
          url,
          frames: [url, "https://voe.sx/e/abc123"],
          iframes: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/abc", "https://voe.sx/e/abc123"],
          requests: [
            { url: "https://primewire.channel/api/v1/l?key=_ot5l", method: "GET", resourceType: "fetch", status: 403 },
            { url: "https://voe.sx/e/abc123", method: "GET", resourceType: "document", status: 200 },
          ],
        };
      },
      fetchJson,
    });
    expect(embedUrls).toEqual([
      "https://primewire.channel/embed/movie?type=movie&imdb=tt0110357&serverOrder=Voe",
    ]);
    expect(link).toMatchObject({ link: "https://voe.sx/e/abc123", host: "voe.sx" });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("falls back to the link endpoint when the embed gives no host link", async () => {
    process.env.WEB_DL_SOURCE_EMBED = "on";
    const fetchJson = vi.fn(fakeJsonFetch({ [movieLinkUrl]: ok(MOVIE_LINK) }));
    const link = await primesrcProvider.link("_ot5l", {
      query: { type: "movie", imdbId: "tt0110357" },
      serverName: "Voe",
      embedPage: async (url) => ({
        url,
        frames: [url, "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/abc"],
        iframes: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/abc", "https://primewire.channel/api/v1/l?key=_ot5l"],
        requests: [
          { url: "https://primewire.channel/api/v1/s?type=movie&imdb=tt0110357", method: "GET", resourceType: "fetch", status: 200 },
          { url: "https://primewire.channel/api/v1/l?key=_ot5l", method: "GET", resourceType: "fetch", status: 403 },
        ],
      }),
      fetchJson,
    });
    expect(fetchJson).toHaveBeenCalledWith(movieLinkUrl);
    expect(link.link).toBe("https://voe.sx/e/t3isw0ddjm9v");
  });

  it("skips same-origin and Cloudflare URLs when it reads the host iframe", () => {
    const embedUrl = "https://primewire.channel/embed/movie?type=movie&tmdb=122&serverOrder=Voe";
    expect(
      embedHostLink(
        {
          url: embedUrl,
          frames: [embedUrl, "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x", "https://plump-plastic.com/?zone=1"],
          iframes: [],
          requests: [],
        },
        embedUrl,
      ),
    ).toBeNull();
    expect(
      embedHostLink(
        {
          url: embedUrl,
          frames: [embedUrl, "https://filemoon.sx/e/xyz", "https://voe.sx/e/abc"],
          iframes: ["about:blank", "https://filemoon.sx/e/xyz"],
          requests: [],
        },
        embedUrl,
      ),
    ).toBe("https://filemoon.sx/e/xyz");
  });
});

describe("server name → adapter", () => {
  it("maps the names the source uses to the adapters", () => {
    expect(adapterForSourceName("Voe")?.id).toBe("voe");
    expect(adapterForSourceName("VOE")?.id).toBe("voe");
    expect(adapterForSourceName("Streamtape")?.id).toBe("streamtape");
    expect(adapterForSourceName("DoodStream")?.id).toBe("dood");
    expect(adapterForSourceName("Dood")?.id).toBe("dood");
    expect(adapterForSourceName("Mixdrop")?.id).toBe("mixdrop");
    expect(adapterForSourceName("Filemoon")?.id).toBe("vidhide");
    expect(adapterForSourceName("Vidhide")?.id).toBe("vidhide");
    expect(adapterForSourceName("Streamplay")?.id).toBe("streamplay");
    expect(adapterForSourceName("Unknownhost")).toBeNull();
    expect(adapterForSourceName("")).toBeNull();
  });

  it("skips an unknown server name without dropping the rest", () => {
    const views = mapSourceServers([
      { name: "Filemoon", key: "wKBWM" },
      { name: "Unknownhost", key: "0zCQo" },
      { name: "Voe", key: "tvVoe1" },
    ]);
    expect(views.map((v) => v.adapter)).toEqual(["vidhide", null, "voe"]);
    expect(views.map((v) => v.supported)).toEqual([true, false, true]);
    expect(views[2].key).toBe("tvVoe1");
  });
});
