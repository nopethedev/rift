import { afterEach, describe, expect, it } from "vitest";
import { defaultSource, findSource, sourceProviders } from "./index";
import {
  DEFAULT_VIDRIFT_MIRROR_URL,
  DEFAULT_VIDRIFT_URL,
  VIDRIFT_ROUTE_LABEL,
  vidriftEmbedPath,
  vidriftEmbedUrl,
  vidriftMirrorEmbedUrlFrom,
  vidriftProvider,
} from "./vidrift";
import { mapSourceServers } from "../hosts";

const previousBase = process.env.WEB_DL_VIDRIFT_URL;
const previousMirror = process.env.WEB_DL_VIDRIFT_MIRROR_URL;

afterEach(() => {
  if (previousBase === undefined) delete process.env.WEB_DL_VIDRIFT_URL;
  else process.env.WEB_DL_VIDRIFT_URL = previousBase;
  if (previousMirror === undefined) delete process.env.WEB_DL_VIDRIFT_MIRROR_URL;
  else process.env.WEB_DL_VIDRIFT_MIRROR_URL = previousMirror;
});

describe("VidRift provider", () => {
  it("sits beside PrimeSrc and is first in the default priority order", () => {
    expect(defaultSource().id).toBe("vidrift");
    expect(sourceProviders.map((p) => p.id)).toEqual(["vidrift", "primesrc"]);
    expect(findSource("vidrift")).toBe(vidriftProvider);
    expect(findSource("primesrc")?.id).toBe("primesrc");
    expect(findSource("missing")).toBeNull();
  });

  it("builds the documented embed URLs from TMDb ids and season/episode", () => {
    expect(DEFAULT_VIDRIFT_URL).toBe("https://embed.vidrift.net");
    expect(DEFAULT_VIDRIFT_MIRROR_URL).toBe("https://embed.vidrift.in");
    expect(vidriftEmbedUrl({ type: "movie", tmdbId: 438631 })).toBe("https://embed.vidrift.net/embed/movie/438631");
    expect(vidriftEmbedUrl({ type: "tv", tmdbId: 1399, season: 1, episode: 1 })).toBe(
      "https://embed.vidrift.net/embed/tv/1399/1/1",
    );
    expect(vidriftEmbedUrl({ type: "tv", tmdbId: 1399, season: 2, episode: 3 }, "https://embed.vidrift.in/")).toBe(
      "https://embed.vidrift.in/embed/tv/1399/2/3",
    );
    expect(vidriftEmbedPath({ type: "movie", tmdbId: 438631 })).toBe("/embed/movie/438631");
    expect(() => vidriftEmbedUrl({ type: "movie", imdbId: "tt1160419" })).toThrow(/TMDb id/);
    expect(() => vidriftEmbedUrl({ type: "movie", tmdbId: 0 })).toThrow(/TMDb id/);
    expect(() => vidriftEmbedUrl({ type: "tv", tmdbId: 1399 })).toThrow(/season and an episode/);
    expect(() => vidriftEmbedUrl({ type: "tv", tmdbId: 1399, season: 1 })).toThrow(/season and an episode/);
  });

  it("reads base overrides at call time and maps the documented mirror URL", () => {
    process.env.WEB_DL_VIDRIFT_URL = "https://embed.example.test/";
    process.env.WEB_DL_VIDRIFT_MIRROR_URL = "https://mirror.example.test/";
    expect(vidriftEmbedUrl({ type: "movie", tmdbId: 603 })).toBe("https://embed.example.test/embed/movie/603");
    expect(vidriftMirrorEmbedUrlFrom("https://embed.vidrift.net/embed/tv/1399/1/2?autoplay=0")).toBe(
      "https://mirror.example.test/embed/tv/1399/1/2?autoplay=0",
    );
    expect(vidriftMirrorEmbedUrlFrom("https://vidrift.net/docs")).toBeNull();
    expect(vidriftMirrorEmbedUrlFrom("https://example.com/embed/movie/1")).toBeNull();
  });

  it("lists one supported VidRift server row and links it to the embed URL", async () => {
    const query = { type: "tv" as const, tmdbId: 1399, season: 1, episode: 2 };
    const found = await vidriftProvider.lookupResult!(query);
    expect(found.route).toEqual({ id: "api", label: VIDRIFT_ROUTE_LABEL });
    expect(found.servers).toHaveLength(1);
    expect(found.servers[0]).toMatchObject({
      name: "VidRift",
      key: "https://embed.vidrift.net/embed/tv/1399/1/2",
    });
    expect(found.skipped).toEqual([]);
    const views = mapSourceServers(found.servers);
    expect(views[0]).toMatchObject({ adapter: "vidrift", supported: true });

    const listed = await vidriftProvider.lookup(query);
    expect(listed).toHaveLength(1);
    expect(listed[0].key).toBe("https://embed.vidrift.net/embed/tv/1399/1/2");

    const link = await vidriftProvider.link(found.servers[0].key);
    expect(link).toEqual({ link: "https://embed.vidrift.net/embed/tv/1399/1/2", host: "embed.vidrift.net" });
  });

  it("accepts the mirror embed host and rejects any other link", async () => {
    const mirror = await vidriftProvider.link("https://embed.vidrift.in/embed/movie/438631");
    expect(mirror).toEqual({ link: "https://embed.vidrift.in/embed/movie/438631", host: "embed.vidrift.in" });
    await expect(vidriftProvider.link("https://example.com/embed/movie/438631")).rejects.toMatchObject({
      code: "source-no-link",
    });
    await expect(vidriftProvider.link("not a url")).rejects.toMatchObject({ code: "source-no-link" });
  });

  it("rejects a lookup without a TMDb id before touching the network", async () => {
    await expect(vidriftProvider.lookupResult!({ type: "movie", imdbId: "tt1160419" })).rejects.toMatchObject({
      code: "source-no-id",
    });
  });
});
