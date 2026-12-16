/**
 * PrimeSrc as a source provider. The default route is the site's own JSON API, by id:
 *
 *   GET {base}/s?imdb=tt0110357&type=movie             → { servers: [ { name, key, quality, file_size, file_name, … } ] }
 *   GET {base}/s?tmdb=32726&season=1&episode=1&type=tv  → the same shape, for one episode
 *   GET {base}/l?key=_ot5l                             → { link: "https://voe.sx/e/…", host: "voe.sx", host_id: 48 }
 *
 * `{base}` is `WEB_DL_SOURCE_URL`, default `https://primesrc.me/api/v1`. The link call goes through the protected source
 * session (`sources/session.ts`): cfsolve (the Rust Cloudflare solver) is tried first for a 403 challenge or widget; if
 * it is missing or fails, the cleared browser session runs with EzSolver and the humanized-click path. The catalogue
 * embed page is off by default (`WEB_DL_SOURCE_EMBED=on` re-enables it). A saved `cf_clearance` pair is only a seed,
 * never the route itself.
 *
 * The page route is kept, and is off by default: open the item page the catalogue site renders, read its
 * `table.movie_version` rows, and follow the `/links/gos/<key>` link the page writes into each row. Two switches pick it:
 *   - `WEB_DL_SOURCE_ROUTE=page`   use the page route instead of the api, for every lookup;
 *   - `WEB_DL_SOURCE_PAGE_FALLBACK=1`  use it only when the api call could not be cleared.
 *
 * The api route lists servers only the downloader can really open: a name no adapter handles is dropped and named in the
 * row (`skipped`), so a run never spends a browser on a host it cannot resolve.
 *
 * The item page's id is Primewire's own, never a TMDb one (their 671 is not TMDb's 671), so on the page route the page is
 * found through the site's own search, and the page's title and year are checked against the film that was asked for. A
 * mismatch never produces rows.
 */
import { capturePage, type CaptureOptions, type CatalogueRead, type EmbedResult, type HandoffEvent } from "../engine";
import { WebdlError } from "../types";
import { fetchJsonFromPage, fetchSourceJson } from "./session";
import { cachedLookup, defaultStore, keys } from "../cache";
import { adapterForSourceName, findAdapter } from "../hosts";
import { maskSourceUrl } from "../mask";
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

/** `api` is the default route; `page` is the old item-page route. */
export type SourceRouteMode = "api" | "page";

/**
 * Which route lists the servers. Read at call time, so a deployment (or a test) changes it without a rebuild.
 * `WEB_DL_SOURCE_ROUTE=page` goes back to the item page; anything else, or nothing, is the api.
 */
export function sourceRouteMode(raw: string | undefined = process.env.WEB_DL_SOURCE_ROUTE): SourceRouteMode {
  return (raw ?? "").trim().toLowerCase() === "page" ? "page" : "api";
}

/**
 * Does the page route run when the api call cannot be cleared? Only when `WEB_DL_SOURCE_PAGE_FALLBACK` is `1` (or `on`,
 * `true`, `yes`). Off by default: the api is the route, and a fallback nobody asked for is a second silent browser.
 */
export function pageFallbackOn(raw: string | undefined = process.env.WEB_DL_SOURCE_PAGE_FALLBACK): boolean {
  return ["1", "on", "true", "yes"].includes((raw ?? "").trim().toLowerCase());
}

/**
 * The catalogue embed page is off by default: it lives on the catalogue host, carries popup ads, and its inner iframe link
 * must never be tried ahead of the protected `/l` call. `WEB_DL_SOURCE_EMBED=on` (or `1`/`true`/`yes`) turns it back on;
 * the code stays behind this flag.
 */
export function embedSourceOn(raw: string | undefined = process.env.WEB_DL_SOURCE_EMBED): boolean {
  return ["1", "on", "true", "yes"].includes((raw ?? "").trim().toLowerCase());
}

/**
 * Split the servers a source listed into the ones an adapter handles and the ones it does not. The api route uses this: a
 * server no adapter handles would only cost a browser and fail, so it is dropped and named. Order is kept on both sides.
 */
export function splitServers(servers: SourceServer[]): { usable: SourceServer[]; skipped: SourceServer[] } {
  const usable: SourceServer[] = [];
  const skipped: SourceServer[] = [];
  for (const server of servers) (adapterForSourceName(server.name) ? usable : skipped).push(server);
  return { usable, skipped };
}

export function primesrcSearchUrl(query: SourceQuery, base = sourceBaseUrl()): string {
  const params = new URLSearchParams();
  // A movie is asked by its IMDb id when it has one; an episode is asked by the TMDb show id the site documents, so a TMDb
  // id wins there even when an IMDb id came along.
  if (query.type === "tv" && query.tmdbId) params.set("tmdb", String(query.tmdbId));
  else if (query.imdbId) params.set("imdb", query.imdbId);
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

/**
 * The source's own embed page, the tiny selector the player shows:
 *   https://primewire.channel/embed/movie?type=movie&tmdb=122&serverOrder=Voe
 *   https://primewire.channel/embed/tv?type=tv&tmdb=1396&season=1&episode=1&serverOrder=Voe
 *
 * It is served by the catalogue host (same origin as the item page) and selects the server by name via `serverOrder`.
 * The server key is not a query parameter of the embed; the page asks `/api/v1/s` for the list itself. The ids the
 * lookup already has (TMDb / IMDb, season, episode) and the server's display name are enough to build it.
 */
export function primesrcEmbedUrl(query: SourceQuery, serverName?: string | null, base = catalogueBaseUrl()): string {
  const params = new URLSearchParams();
  params.set("type", query.type);
  if (query.type === "tv" && query.tmdbId) params.set("tmdb", String(query.tmdbId));
  else if (query.imdbId) params.set("imdb", query.imdbId);
  else if (query.tmdbId) params.set("tmdb", String(query.tmdbId));
  else throw new WebdlError("An embed URL needs a TMDb or IMDb id.", 400, "source-no-id");
  if (query.type === "tv") {
    if (query.season !== undefined) params.set("season", String(query.season));
    if (query.episode !== undefined) params.set("episode", String(query.episode));
  }
  const name = (serverName || "").trim();
  if (name) params.set("serverOrder", name);
  return `${base.replace(/\/+$/, "")}/embed/${query.type}?${params.toString()}`;
}

/**
 * Read the host link out of the embed capture: the iframe the embed mounted (the actual video host page) or a host
 * document request it made. Same-origin API calls, Cloudflare Turnstile frames and the embed's ad host are skipped; a
 * URL an adapter handles wins over an unknown one.
 */
export function embedHostLink(embed: EmbedResult | null | undefined, embedUrl: string): string | null {
  if (!embed) return null;
  let embedOrigin = "";
  try {
    embedOrigin = new URL(embedUrl).origin;
  } catch {
    embedOrigin = "";
  }
  const skipHost = (host: string): boolean =>
    /(^|\.)(challenges\.cloudflare\.com|cloudflare\.com|plump-plastic\.com|primesrc\.me)$/i.test(host);
  const candidates: string[] = [
    ...(embed.iframes ?? []),
    ...(embed.frames ?? []),
    ...(embed.requests ?? [])
      .filter((r) => !r.resourceType || ["document", "subframe", "iframe"].includes(r.resourceType))
      .map((r) => r.url),
  ];
  const valid: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    let u: URL;
    try {
      u = new URL(String(raw ?? ""));
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (embedOrigin && u.origin === embedOrigin) continue;
    if (skipHost(u.hostname)) continue;
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    valid.push(u.href);
  }
  return valid.find((url) => findAdapter(url) !== null) ?? valid[0] ?? null;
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

/** Open the source's embed page in the browser, click its play splash, and keep what its frames and requests carried. */
async function defaultEmbedPage(
  url: string,
  opts: {
    frames?: import("../types").FrameSink;
    handoffMs?: number;
    onHandoff?: (event: HandoffEvent) => void;
    onChallenge?: NonNullable<CaptureOptions["onChallenge"]>;
    session?: (opts: CaptureOptions) => import("../engine").CaptureSession;
  },
): Promise<EmbedResult | null> {
  const options: CaptureOptions = {
    pageUrl: url,
    host: "source",
    embed: true,
    // Short on purpose: the embed is the preferred path, and a page that gives nothing must not hold up the fallback.
    timeoutMs: Math.min(Number(process.env.WEB_DL_EMBED_MS) || 20_000, 20_000),
    attempts: 1,
    settleMs: 5000,
    frames: !!opts.frames,
    onFrame: opts.frames?.onFrame,
    onFrameError: opts.frames?.onFrameError,
    handoffMs: opts.handoffMs ?? 0,
    onHandoff: opts.onHandoff,
    onChallenge: opts.onChallenge,
  };
  const live = opts.session?.(options);
  const result = live ? await live.result : await capturePage(options);
  for (const line of result.log ?? []) {
    if (/^embed:/.test(String(line))) console.log(`[webdl] source: ${String(line)}`);
  }
  return result.embed ?? null;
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

/** The list call, `/s`. The default route asks this first; the page route asks it only when the page carried no table. */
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
      keep: (servers) => Array.isArray(servers) && servers.length > 0,
      valid: (servers) => Array.isArray(servers) && servers.length > 0,
      produce: () => apiServers(fetchJson, query),
    });
  },

  async lookupResult(query, opts = {}) {
    const store = opts.store ?? defaultStore();
    // The api is the default route; `WEB_DL_SOURCE_ROUTE=page` asks for the item page instead.
    const mode = sourceRouteMode();
    const base = mode === "page" ? catalogueBaseUrl() : sourceBaseUrl();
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

    /** The api route: `/s` for the list, `/l` per server later. It keeps only servers an adapter can open. */
    const apiRoute = async (): Promise<SourceLookup> => {
      const listed = await apiServers(fetchJson, query);
      const { usable, skipped } = splitServers(listed);
      if (!listed.length) return { servers: [], skipped: [], route: SOURCE_ROUTES.api };
      // Every server unusable: say which ones, instead of an empty list the row cannot explain.
      if (!usable.length) {
        throw new WebdlError(
          `The source listed ${listed.length} server(s) and no adapter handles any of them: ${skipped.map((s) => s.name).join(", ")}.`,
          502,
          "source-no-adapter",
        );
      }
      const dropped = skipped.length ? `; skipped ${skipped.length} with no adapter (${skipped.map((s) => s.name).join(", ")})` : "";
      console.log(`[webdl] source: ${usable.length} usable server(s) from ${primesrcSearchUrl(query)}${dropped}`);
      return { servers: usable, skipped, route: SOURCE_ROUTES.api };
    };

    /** The page route: the item page the catalogue site renders, and the table it carries. Off unless asked for. */
    const pageRoute = async (): Promise<SourceLookup> => {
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
        root: `${catalogueBaseUrl()}/home`,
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

      // No table on the page at all: the api, named as such in the row.
      console.log(`[webdl] source: the item page ${page.url} carried no source table; asking the api`);
      const fallback = await apiServers(fetchJson, query);
      if (!fallback.length) {
        throw new WebdlError(
          `The item page ${page.url} carried no source table, and the api listed no servers either.`,
          502,
          "source-empty",
        );
      }
      return { servers: fallback, route: SOURCE_ROUTES.api, pageUrl: page.url, pageTitle: page.pageTitle, chosenTitle };
    };

    return cachedLookup<SourceLookup>({
      kind: "source",
      key: keys.sourceLookup(query, base),
      name: "source",
      store,
      // Only a real list is kept; a challenge, a mismatch and an error are asked again.
      keep: (found) => Array.isArray(found?.servers) && found.servers.length > 0,
      // A stored entry with no route, a non-list or an empty list is dropped and asked again, never trusted.
      valid: (found) =>
        !!found &&
        Array.isArray(found.servers) &&
        found.servers.length > 0 &&
        typeof found.route?.label === "string" &&
        found.route.label.trim().length > 0,
      produce: async () => {
        if (mode === "page") return pageRoute();
        try {
          return await apiRoute();
        } catch (e) {
          // The fallback runs only when the owner asked for it, and never hides why the api failed.
          if (!pageFallbackOn()) throw e;
          const why = e instanceof Error ? e.message : String(e);
          console.log(`[webdl] source: the api route failed (${why}); WEB_DL_SOURCE_PAGE_FALLBACK is on, asking the item page`);
          const found = await pageRoute();
          return { ...found, route: SOURCE_ROUTES["page-fallback"] };
        }
      },
    });
  },

  async link(key, opts = {}) {
    const token = opts.token?.trim() || "";
    // Off by default (`WEB_DL_SOURCE_EMBED=on` restores it): open the source's own embed page (the page the player
    // shows) and read the inner video-host iframe from it. The embed has popup ads and must not run ahead of the
    // protected `/l` call below, which now tries the Rust solver cfsolve first (with the browser + EzSolver fallback).
    if (embedSourceOn() && opts.query && opts.serverName) {
      let embedUrl = "";
      try {
        embedUrl = primesrcEmbedUrl(opts.query, opts.serverName);
      } catch {
        embedUrl = "";
      }
      if (embedUrl) {
        try {
          const embedded = opts.embedPage ? await opts.embedPage(embedUrl) : await defaultEmbedPage(embedUrl, opts);
          const linked = embedHostLink(embedded, embedUrl);
          if (linked) {
            console.log(`[webdl] source: embed ${maskSourceUrl(embedUrl)} gave the host link ${linked}`);
            return { link: linked, host: safeHost(linked), hostId: null } satisfies SourceLink;
          }
          const seen = embedded
            ? `${embedded.frames?.length ?? 0} frame(s), ${embedded.iframes?.length ?? 0} iframe(s), ${embedded.requests?.length ?? 0} request(s)`
            : "no capture";
          console.log(
            `[webdl] source: embed ${maskSourceUrl(embedUrl)} gave no host link (${seen}); asking the link endpoint`,
          );
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          console.log(`[webdl] source: embed ${maskSourceUrl(embedUrl)} failed (${why}); asking the link endpoint`);
        }
      }
    }

    // The page route only (`WEB_DL_SOURCE_ROUTE=page`): follow the `/links/gos/<key>` page the item page wrote. The api
    // route asks `/l` for the key and never opens the catalogue page.
    if (opts.gosUrl && sourceRouteMode() === "page") {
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
      solver?: string;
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
      solver: res.solver,
      nopecha: res.nopecha,
    } satisfies SourceLink;
  },
};
