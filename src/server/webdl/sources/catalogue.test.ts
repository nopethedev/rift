/**
 * The source route the owner asked for: the item page the site itself renders, not the JSON endpoint.
 *
 * The fixture is a real capture, taken live from primewire.channel on 2026-12-13 with
 * `scripts/camoufox/capture.py` in catalogue mode: 17 rows off
 * `/movie/382104-the-lord-of-the-rings-the-return-of-the-king`, each with the `/links/gos/<key>` link the page's own
 * script wrote into it. These tests pin what is done with it: the title check, the route label, the one-week cache, the
 * hidden fallback, and the gos link being followed before any JSON call.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogueRead } from "../engine";
import { memoryStore } from "../cache";
import { catalogueServers, primesrcLinkUrl, primesrcProvider, titleAgrees, titleWords, titleYear } from "./primesrc";
import { SOURCE_ROUTES } from "./types";
import { fakeJsonFetch, ok } from "./fixtures";

const LIVE = JSON.parse(
  readFileSync(path.join(process.cwd(), "src", "server", "webdl", "sources", "__fixtures__", "catalogue-lotr3.json"), "utf8"),
) as CatalogueRead;

const MOVIE = { type: "movie" as const, tmdbId: 122 };
const WANTED = { name: "The Lord of the Rings: The Return of the King", year: 2003 };

beforeEach(() => {
  delete process.env.WEB_DL_SOURCE_URL;
  delete process.env.WEB_DL_CATALOGUE_URL;
});

describe("the real item page capture", () => {
  it("carries every source row with the gos link the page filled in", () => {
    expect(LIVE.pageTitle).toBe("The Lord of the Rings: The Return of the King (2003) | PrimeWire");
    expect(LIVE.rows).toHaveLength(17);
    expect(LIVE.rows.filter((r) => r.href.includes("/links/gos/"))).toHaveLength(17);
    expect(LIVE.rows.map((r) => r.host)).toContain("Voe");
    expect(titleYear(LIVE.pageTitle)).toBe(2003);
  });

  it("reads the rows as servers, with the host ids and versions the page printed", () => {
    const servers = catalogueServers(LIVE);
    expect(servers).toHaveLength(17);
    const voe = servers.find((s) => s.name === "Voe")!;
    expect(voe.gosUrl).toMatch(/^https:\/\/primewire\.channel\/links\/gos\/[A-Za-z0-9_-]+$/);
    expect(voe.key).toBe(voe.gosUrl!.split("/").pop());
    expect(voe.hostId).toBe(48);
    expect(servers.find((s) => s.name === "PrimeVid A")!.hostId).toBe(81);
    expect(servers.every((s) => s.key.length > 0)).toBe(true);
  });
});

describe("the title check", () => {
  it("accepts the film the page really is", () => {
    expect(titleAgrees(LIVE.pageTitle, WANTED, "movie").ok).toBe(true);
  });

  it("rejects a different film with the same name, and says both names", () => {
    const remake = titleAgrees(LIVE.pageTitle, { name: WANTED.name, year: 1955 }, "movie", WANTED.name);
    expect(remake.ok).toBe(false);
    expect(remake.reason).toContain("the page's year is 2003 and the film's is 1955");
    expect(remake.reason).toContain("it was not used for");

    const other = titleAgrees(LIVE.pageTitle, { name: "The Lady with the Camilias", year: 1911 }, "movie");
    expect(other.ok).toBe(false);
    expect(other.reason).toContain("not this title");
  });

  it("accepts an alternative release title, and a series page with no year", () => {
    const potter = "Harry Potter and the Sorcerer's Stone (2001) | PrimeWire";
    expect(titleAgrees(potter, { name: "Harry Potter and the Philosopher's Stone", year: 2001 }, "movie").ok).toBe(true);
    const episode = "Game of Thrones S1 E1 | PrimeWire";
    expect(titleAgrees(episode, { name: "Game of Thrones", year: 2011 }, "tv").ok).toBe(true);
    // A series page that prints the season year one year off still passes; a film does not.
    expect(titleAgrees("Game of Thrones (2012) | PrimeWire", { name: "Game of Thrones", year: 2011 }, "tv").ok).toBe(true);
  });

  it("keeps the film's own words, not the words every page carries", () => {
    expect(titleWords("The Lord of the Rings: The Return of the King (2003)")).toEqual([
      "lord",
      "rings",
      "return",
      "king",
      "2003",
    ]);
  });
});

describe("the page route", () => {
  it("returns the rows with the route the row shows, and keeps them for a week", async () => {
    const read = vi.fn(async () => LIVE);
    const titleFor = vi.fn(async () => WANTED);
    const store = memoryStore();
    const first = await primesrcProvider.lookupResult!(MOVIE, { catalogue: read, titleFor, store });
    expect(first.route).toBe(SOURCE_ROUTES.page);
    expect(first.route.label).toBe("via the page's source table");
    expect(first.servers).toHaveLength(17);
    expect(first.pageUrl).toBe(LIVE.url);
    expect(first.pageTitle).toContain("(2003)");
    expect(titleFor).toHaveBeenCalledTimes(1);

    const second = await primesrcProvider.lookupResult!(MOVIE, { catalogue: read, titleFor, store });
    expect(second.servers).toHaveLength(17);
    // The cached answer needs no page and no TMDb: one week of the same list.
    expect(read).toHaveBeenCalledTimes(1);
    expect(titleFor).toHaveBeenCalledTimes(1);
  });

  it("never uses the rows of a page that is not the film, and never caches that", async () => {
    const store = memoryStore();
    const read = vi.fn(async () => LIVE);
    const error = (await primesrcProvider
      .lookupResult!(MOVIE, { catalogue: read, titleFor: async () => ({ name: WANTED.name, year: 1955 }), store })
      .catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-title-mismatch");
    expect(error.message).toContain('"The Lord of the Rings: The Return of the King (2003)"');
    expect(error.message).toContain("(1955)");
    // A mismatch is not an answer: the next call asks the page again.
    await primesrcProvider
      .lookupResult!(MOVIE, { catalogue: read, titleFor: async () => ({ name: WANTED.name, year: 1955 }), store })
      .catch(() => {});
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("uses the hidden api only when the page carries no table, and names that route", async () => {
    const empty: CatalogueRead = { ...LIVE, rows: [], total: 0, filled: 0 };
    const fetchJson = fakeJsonFetch({
      [`https://primesrc.test/api/v1/s?tmdb=122&type=movie`]: ok(JSON.stringify({ servers: [{ name: "Voe", key: "aK5a0" }] })),
    });
    process.env.WEB_DL_SOURCE_URL = "https://primesrc.test/api/v1";
    const found = await primesrcProvider.lookupResult!(MOVIE, {
      catalogue: async () => empty,
      titleFor: async () => WANTED,
      fetchJson,
      store: memoryStore(),
    });
    expect(found.route).toBe(SOURCE_ROUTES.api);
    expect(found.route.label).toBe("via api fallback");
    expect(found.servers).toEqual([{ name: "Voe", key: "aK5a0", quality: null, fileName: null, fileSize: null }]);
  });

  it("stops with a clear line when TMDb cannot give the title to search for", async () => {
    const error = (await primesrcProvider
      .lookupResult!({ type: "movie", imdbId: "tt0167260" }, { catalogue: async () => LIVE, titleFor: async () => null, store: memoryStore() })
      .catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-no-title");
    expect(error.message).toContain("TMDb did not answer");
  });
});

describe("the gos link is followed before any JSON call", () => {
  it("takes the host page the redirect page reached, and reports the challenge it passed", async () => {
    const link = await primesrcProvider.link("Mn9h0", {
      gosUrl: "https://primewire.channel/links/gos/Mn9h0",
      followPage: async () => ({
        url: "https://primewire.channel/links/gos/Mn9h0",
        finalUrl: "https://voe.sx/himdxaodd3ks",
        redirected: true,
        challenge: "solved",
        seconds: 22,
      }),
      fetchJson: async () => {
        throw new Error("the link endpoint must not be called when the gos page reached the host");
      },
    });
    expect(link.link).toBe("https://voe.sx/himdxaodd3ks");
    expect(link.host).toBe("voe.sx");
    expect(link.challenge).toMatchObject({ state: "solved", seconds: 22 });
  });

  it("falls back to the link endpoint when the gos page never leaves", async () => {
    const fetchJson = fakeJsonFetch({
      "https://primesrc.me/api/v1/l?key=Mn9h0&token=t0k": ok('[{"link":"https://voe.sx/e/fallback","host":"voe.sx","host_id":48}]'),
    });
    const link = await primesrcProvider.link("Mn9h0", {
      gosUrl: "https://primewire.channel/links/gos/Mn9h0",
      token: "t0k",
      followPage: async () => ({
        url: "https://primewire.channel/links/gos/Mn9h0",
        finalUrl: "https://primewire.channel/links/gos/Mn9h0",
        redirected: false,
        challenge: "unsolved",
        seconds: 40,
      }),
      fetchJson,
    });
    expect(link.link).toBe("https://voe.sx/e/fallback");
    expect(link.hostId).toBe(48);
  });

  it("sends the token exactly as the site does, and only when the source gave one", () => {
    expect(primesrcLinkUrl("aK5a0", "https://primesrc.me/api/v1", "t 0k")).toBe(
      "https://primesrc.me/api/v1/l?key=aK5a0&token=t%200k",
    );
    expect(primesrcLinkUrl("aK5a0", "https://primesrc.me/api/v1")).toBe("https://primesrc.me/api/v1/l?key=aK5a0");
  });
});
