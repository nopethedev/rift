/**
 * PrimeSrc (the Primewire source) as a source provider.
 *
 * The normal route is the site's own item page, rendered in the Camoufox browser:
 *
 *   https://primewire.channel/  → the page's own search box → `/filter?s=…&ds=…` → the item page
 *   the item page's `table.movie_version` rows → host, host id, quality, views, and the `/links/gos/<key>` link the page
 *   itself writes into each row. Following that link solves its own Turnstile and lands on the host page.
 *
 * Nothing here calls `/api/v1/s` on the normal route. That endpoint stays as a hidden fallback for an item page that
 * carries no source table at all, and the row says which route ran (`via the page's source table` / `via api fallback`).
 *
 * The item page's id is Primewire's own, never a TMDb one (their 671 is not TMDb's 671), so the page is found through the
 * site's own search, and the page's title and year are checked against the film that was asked for. A mismatch never
 * produces rows.
 */
import { capturePage, type CaptureOptions, type CatalogueRead, type HandoffEvent } from "../engine";
import { WebdlError } from "../types";
import { fetchJsonFromPage, fetchSourceJson } from "./session";
import { cachedLookup, defaultStore, keys } from "../cache";
import {
  SOURCE_ROUTES,
  parseProviderJson,
  type JsonFetch,
  type SourceLink,
  type SourceLookup,
  type SourceProvider,
  type SourceQuery,
  type SourceServer,
} from "./types";

export const DEFAULT_SOURCE_URL = "https://primesrc.me/api/v1";

/** The site whose item page carries the source table. Read at call time, so a mirror can be set without a rebuild. */
export const DEFAULT_CATALOGUE_URL = "https://primewire.channel";

/** Read at call time so a test (or a deployment) can point at another mirror. */
export function sourceBaseUrl(): string {
  return (process.env.WEB_DL_SOURCE_URL || DEFAULT_SOURCE_URL).replace(/\/+$/, "");
}

/** The catalogue site's own base, where the item page is found through its search box. */
export function catalogueBaseUrl(): string {
  return (process.env.WEB_DL_CATALOGUE_URL || DEFAULT_CATALOGUE_URL).replace(/\/+$/, "");
}

export function primesrcSearchUrl(query: SourceQuery, base = sourceBaseUrl()): string {
  const params = new URLSearchParams();
  if (query.imdbId) params.set("imdb", query.imdbId);
  else if (query.tmdbId) params.set("tmdb", String(query.tmdbId));
  else throw new WebdlError("A source lookup needs a TMDb or IMDb id.", 400, "source-no-id");
  params.set("type", query.type);
  if (query.type === "tv") {
    if (query.season !== undefined) params.set("season", String(query.season));
    if (query.episode !== undefined) params.set("episode", String(query.episode));
  }
  return `${base}/s?${params.toString()}`;
}

/** The link call. `token` is sent exactly as the site's own script sends it, and only when the source gave one. */
export function primesrcLinkUrl(key: string, base = sourceBaseUrl(), token?: string | null): string {
  const url = `${base}/l?key=${encodeURIComponent(key)}`;
  return token && token.trim() ? `${url}&token=${encodeURIComponent(token.trim())}` : url;
}

interface RawServer {
  name?: unknown;
  key?: unknown;
  quality?: unknown;
  file_name?: unknown;
  file_size?: unknown;
  token?: unknown;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `host_id` comes as a number, sometimes as a numeric string. */
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;

export interface LinkPayload {
  link: string | null;
  host: string | null;
  hostId: number | null;
}

/**
 * The shapes the link endpoint really answers, newest first:
 *   [{ "link": "https://lplaygo.com/e/o786oxjyk46z", "host": "luluvdoo.com", "host_id": 68 }]   ← what it sends today
 *   { "link": "…", "host": "luluvdoo.com", "host_id": 68 }                                   ← the shape the docs show
 * An empty array gives `link: null`, so the caller says "no link" in plain words. Any other entry is skipped, not fatal:
 * one bad row must not hide a good one after it.
 */
export function parseLinkPayload(data: unknown): LinkPayload {
  const rows: unknown[] = Array.isArray(data) ? data : [data];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const inner = isRecord(row.data) ? row.data : row;
    const link = text(inner.link);
    if (!link) continue;
    return { link, host: text(inner.host), hostId: num(inner.host_id) };
  }
  return { link: null, host: null, hostId: null };
}

/** The words of a title, lowercase, without punctuation or accents. Used for the title check only. */
export function titleWords(value: string): string[] {
  return (value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length > 1 && !["the", "and", "of", "a", "an"].includes(w));
}

/** The first `(2003)` in a page title, or null. */
export function titleYear(value: string): number | null {
  const found = /\((?:19|20)\d{2}\)/.exec(value || "");
  return found ? Number(found[0].slice(1, 5)) : null;
}

export interface TitleCheck {
  ok: boolean;
  /** How many of the wanted title's own words the page carried, 0..1. */
  overlap: number;
  pageYear: number | null;
  /** One sentence for the row when it failed. */
  reason?: string;
}

/**
 * Does the item page carry the film that was asked for? A name check with a year check on top, never a filter on the
 * search result alone: the site can have several films with one name (a remake), and its ids are its own.
 *
 * A page that prints a different year fails for a film. A series' episode page often prints no year at all, so for a
 * series the year is only checked when the page prints one, and a one-year gap is allowed (the site can print the season
 * year, TMDb the show's first year). Most of the wanted title's words must be on the page: an alternative release title
 * (`Philosopher` vs `Sorcerer`) still passes, an unrelated film does not.
 */
export function titleAgrees(
  pageTitle: string,
  wanted: { name: string; year?: number } | null | undefined,
  type: "movie" | "tv",
  wantedLabel?: string,
): TitleCheck {
  const asked = (wanted?.name ?? "").trim();
  const pageYear = titleYear(pageTitle);
  if (!asked) return { ok: true, overlap: 1, pageYear };
  const wantedWords = titleWords(asked);
  const pageWords = new Set(titleWords(pageTitle));
  const hit = wantedWords.filter((w) => pageWords.has(w)).length;
  const overlap = wantedWords.length ? hit / wantedWords.length : 0;
  const enough = wantedWords.length > 0 && overlap >= 0.66;
  const yearAsked = wanted?.year;
  let yearOk = true;
  if (yearAsked !== undefined && yearAsked !== null && pageYear !== null) {
    yearOk = type === "movie" ? pageYear === yearAsked : Math.abs(pageYear - yearAsked) <= 1;
  }
  if (enough && yearOk) return { ok: true, overlap, pageYear };
  const at = (pageTitle || "").replace(/\s*\|\s*PrimeWire\s*$/i, "").trim() || "a page with no title";
  const ask = `${wantedLabel?.trim() || asked}${yearAsked ? ` (${yearAsked})` : ""}`;
  const why = !enough
    ? `the page's title is not this title (${Math.round(overlap * 100)}% of its words)`
    : `the page's year is ${pageYear} and the film's is ${yearAsked}`;
  return { ok: false, overlap, pageYear, reason: `the item page says "${at}" (${why}); it was not used for ${ask}` };
}

/** Turn the rendered page's rows into servers. A row without a host name or a gos key cannot be resolved: it is skipped. */
export function catalogueServers(read: CatalogueRead): SourceServer[] {
  const out: SourceServer[] = [];
  for (const row of read.rows) {
    const name = (row.host || "").replace(/\s+/g, " ").trim();
    const gosUrl = (row.href || "").trim();
    const key = (row.key || (gosUrl ? gosUrl.replace(/\/+$/, "").split("/").pop() ?? "" : "")).trim();
    if (!name || !key) continue;
    out.push({
      name,
      key,
      quality: row.quality?.trim() || null,
      // The page has no file name for a row; its size would need the host page, which is a later step.
      fileName: null,
      fileSize: null,
      gosUrl: gosUrl || null,
      hostId: num(row.hostId),
      version: row.version ?? null,
      views: row.views ?? null,
    });
  }
  return out;
}

/** The film's own title and year, from TMDb. Null when TMDb cannot answer: then the site cannot be searched for it. */
async function tmdbTitleFor(query: SourceQuery): Promise<{ name: string; year?: number } | null> {
  try {
    const { getMovie, getTv, tmdb } = await import("@/server/tmdb");
    let id = query.tmdbId;
    // An IMDb id only: TMDb's /find gives the numeric id the title endpoints need.
    if (!id && query.imdbId) {
      const found = (await tmdb(`/find/${encodeURIComponent(query.imdbId)}`, { external_source: "imdb_id" })) as {
        movie_results?: { id: number }[];
        tv_results?: { id: number }[];
      };
      const hit = query.type === "movie" ? found.movie_results?.[0] : found.tv_results?.[0];
      id = hit?.id;
    }
    if (!id) return null;
    const data = (await (query.type === "movie" ? getMovie(id) : getTv(id))) as {
      title?: string;
      name?: string;
      release_date?: string;
      first_air_date?: string;
    };
    const name = (data.title ?? data.name ?? "").trim();
    if (!name) return null;
    const year = Number((data.release_date ?? data.first_air_date ?? "").slice(0, 4)) || undefined;
    return { name, year };
  } catch {
    return null;
  }
}

/** The catalogue page, read by the browser: the site's own search, then the item page's own table. */
async function defaultCatalogueRead(
  spec: CaptureOptions["catalogue"],
  opts: {
    frames?: import("../types").FrameSink;
    handoffMs?: number;
    onHandoff?: (event: HandoffEvent) => void;
    onChallenge?: NonNullable<CaptureOptions["onChallenge"]>;
    session?: (opts: CaptureOptions) => import("../engine").CaptureSession;
  },
): Promise<CatalogueRead> {
  const options: CaptureOptions = {
    // The run starts at the site root and finds its own way to the item page.
    pageUrl: "",
    host: "source",
    catalogue: spec,
    timeoutMs: Number(process.env.WEB_DL_CATALOGUE_MS) || 120_000,
    attempts: 1,
    frames: !!opts.frames,
    onFrame: opts.frames?.onFrame,
    onFrameError: opts.frames?.onFrameError,
    handoffMs: opts.handoffMs ?? 0,
    onHandoff: opts.onHandoff,
    onChallenge: opts.onChallenge,
  };
  const live = opts.session?.(options);
  const result = live ? await live.result : await capturePage(options);
  if (!result.catalogue) {
    throw new WebdlError(
      `catalogue: the browser never read the item page (${result.log.slice(-2).join(" · ") || "no reason given"})`,
      502,
      "source-catalogue",
    );
  }
  return result.catalogue;
}

/** Follow one `/links/gos/<key>` page through its own Turnstile to the host page it redirects to. */
async function defaultFollowPage(
  url: string,
  opts: {
    frames?: import("../types").FrameSink;
    handoffMs?: number;
    onHandoff?: (event: HandoffEvent) => void;
    onChallenge?: NonNullable<CaptureOptions["onChallenge"]>;
    session?: (opts: CaptureOptions) => import("../engine").CaptureSession;
  },
) {
  const options: CaptureOptions = {
    pageUrl: url,
    host: "source",
    follow: true,
    timeoutMs: Number(process.env.WEB_DL_CATALOGUE_MS) || 120_000,
    attempts: 1,
    frames: !!opts.frames,
    onFrame: opts.frames?.onFrame,
    onFrameError: opts.frames?.onFrameError,
    handoffMs: opts.handoffMs ?? 0,
    onHandoff: opts.onHandoff,
    onChallenge: opts.onChallenge,
  };
  const live = opts.session?.(options);
  const result = live ? await live.result : await capturePage(options);
  return result.followed ?? { url, finalUrl: url, redirected: false, challenge: "unknown", seconds: 0 };
}

/** Split the JSON answer into servers. Shared by the hidden API fallback and by the old `lookup` path. */
function serversFromJson(data: unknown): SourceServer[] {
  const raw = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.servers) ? data.servers : [];
  const token = isRecord(data) && isRecord(data.info) ? text(data.info.token) : null;
  const servers: SourceServer[] = [];
  for (const row of raw) {
    if (!isRecord(row)) continue;
    const name = text(row.name);
    const key = text(row.key);
    if (!name || !key) continue;
    const own = text(row.token) ?? token;
    servers.push({
      name,
      key,
      quality: text(row.quality),
      fileName: text(row.file_name),
      fileSize: text(row.file_size),
      ...(own ? { token: own } : {}),
    });
  }
  return servers;
}

/** The hidden fallback: ask the JSON endpoint, only when the rendered page carried no table. */
async function apiServers(fetchJson: JsonFetch, query: SourceQuery): Promise<SourceServer[]> {
  const url = primesrcSearchUrl(query);
  const res = await fetchJson(url);
  const data = parseProviderJson<{ servers?: RawServer[] } | RawServer[]>(res, `source lookup (${query.type})`, url);
  return serversFromJson(data);
}

const safeHost = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

export const primesrcProvider: SourceProvider = {
  id: "primesrc",
  label: "PrimeSrc",
  baseUrl: sourceBaseUrl,

  async lookup(query, opts = {}) {
    const fetchJson =
      opts.fetchJson ??
      ((url: string) =>
        fetchSourceJson(url, {
          frames: opts.frames,
          handoffMs: opts.handoffMs,
          onHandoff: opts.onHandoff,
          onChallenge: opts.onChallenge,
          session: opts.session,
        }));
    const base = sourceBaseUrl();
    return cachedLookup<SourceServer[]>({
      kind: "source",
      key: keys.source(query, base),
      name: "source",
      store: opts.store ?? defaultStore(),
      // An empty server list is never kept: a source that was down must be asked again.
      keep: (servers) => servers.length > 0,
      produce: () => apiServers(fetchJson, query),
    });
  },

  async lookupResult(query, opts = {}) {
    const store = opts.store ?? defaultStore();
    const base = catalogueBaseUrl();
    const fetchJson =
      opts.fetchJson ??
      ((url: string) =>
        fetchSourceJson(url, {
          frames: opts.frames,
          handoffMs: opts.handoffMs,
          onHandoff: opts.onHandoff,
          onChallenge: opts.onChallenge,
          session: opts.session,
        }));
    const read = opts.catalogue ?? ((spec) => defaultCatalogueRead(spec, opts));
    const titleFor = opts.titleFor ?? tmdbTitleFor;

    return cachedLookup<SourceLookup>({
      kind: "source",
      key: keys.source(query, base),
      name: "source",
      store,
      // Only a real table is kept, and only for a title the page really is. A mismatch and an error are asked again.
      keep: (found) => found.servers.length > 0,
      produce: async () => {
        const wanted = await titleFor(query);
        if (!wanted) {
          throw new WebdlError(
            `The source needs the film's title to search the site, and TMDb did not answer for ${query.imdbId ?? query.tmdbId}.`,
            502,
            "source-no-title",
          );
        }
        const spec = {
          query: wanted.name,
          year: wanted.year,
          type: query.type,
          season: query.season,
          episode: query.episode,
          // The site's own home page holds the search box; the item page is found from there, never from a TMDb id.
          root: `${base}/home`,
        };
        const page = await read(spec);

        // A title the page is not: the rows are never used. Said plainly, with both names, and never cached.
        const check = titleAgrees(page.pageTitle, wanted, query.type, wanted.name);
        if (!check.ok) {
          throw new WebdlError(`The source page is not the film that was asked for: ${check.reason}.`, 502, "source-title-mismatch");
        }

        const servers = catalogueServers(page);
        const chosenTitle = page.chosenTitle || page.pageTitle;
        if (servers.length) {
          console.log(
            `[webdl] source: ${servers.length} server(s) off the item page ${page.url} (chosen "${chosenTitle}", page title "${page.pageTitle}")`,
          );
          return { servers, route: SOURCE_ROUTES.page, pageUrl: page.url, pageTitle: page.pageTitle, chosenTitle };
        }

        // No table on the page at all: the hidden JSON fallback, named as such in the row.
        console.log(`[webdl] source: the item page ${page.url} carried no source table; asking the api fallback`);
        const fallback = await apiServers(fetchJson, query);
        if (!fallback.length) {
          throw new WebdlError(
            `The item page ${page.url} carried no source table, and the api fallback listed no servers either.`,
            502,
            "source-empty",
          );
        }
        return { servers: fallback, route: SOURCE_ROUTES.api, pageUrl: page.url, pageTitle: page.pageTitle, chosenTitle };
      },
    });
  },

  async link(key, opts = {}) {
    const token = opts.token?.trim() || "";
    // The page's own link first: it solves its own Turnstile and goes on to the host, so no JSON call is needed.
    if (opts.gosUrl) {
      const followed = await (opts.followPage ?? defaultFollowPage)(opts.gosUrl, opts);
      const host = followed.redirected ? safeHost(followed.finalUrl) : null;
      if (host && /^https?:\/\//i.test(followed.finalUrl)) {
        return {
          link: followed.finalUrl,
          host,
          hostId: null,
          challenge: {
            state: "solved",
            how: "click",
            seconds: followed.seconds,
            summary: `followed the page's own source link after a challenge: ${followed.url}`,
          },
        } satisfies SourceLink;
      }
      console.log(
        `[webdl] source: the gos page ${opts.gosUrl} did not reach a host page (challenge ${followed.challenge}); asking the link endpoint`,
      );
    }

    const url = primesrcLinkUrl(key, sourceBaseUrl(), token);
    // The browser page is the default: this endpoint answers a Node request with a Cloudflare 403.
    const res: {
      status: number;
      body: string;
      cookies?: string;
      userAgent?: string;
      clearance?: boolean;
      calibrationUsed?: boolean;
      challenge?: import("../types").ChallengeInfo;
      nopecha?: { loaded: boolean; keySet?: string; detail?: string; skipped?: boolean };
    } = opts.page
      ? await opts.page(url)
      : opts.fetchJson
        ? await opts.fetchJson(url)
        : await fetchJsonFromPage(url, {
            frames: opts.frames,
            handoffMs: opts.handoffMs,
            onHandoff: opts.onHandoff,
            onChallenge: opts.onChallenge,
            // The row's own live browser: a stalled source call pauses in the session the owner's click goes back into.
            session: opts.session,
          });
    const payload = parseLinkPayload(parseProviderJson<unknown>(res, "source link", url));
    const link = payload.link;
    if (!link || !/^https?:\/\//i.test(link)) {
      throw new WebdlError("The source returned no host page for that key (dead key or region block).", 502, "source-no-link");
    }
    return {
      link,
      host: payload.host,
      hostId: payload.hostId,
      cookies: res.cookies,
      userAgent: res.userAgent,
      clearance: res.clearance,
      calibrationUsed: res.calibrationUsed,
      challenge: res.challenge,
      nopecha: res.nopecha,
    } satisfies SourceLink;
  },
};
