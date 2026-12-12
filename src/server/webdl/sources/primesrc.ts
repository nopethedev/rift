/**
 * PrimeSrc (the Primewire JSON API) as a source provider.
 *
 *   GET {base}/s?imdb=tt0110357&type=movie           → { servers: [{ name, key, quality, file_name, file_size }] }
 *   GET {base}/s?tmdb=32726&season=1&episode=1&type=tv
 *   GET {base}/l?key=_ot5l                           → { link, host_id, host }
 *
 * The API is behind Cloudflare: a plain fetch gets `403` and `<title>Just a moment...</title>`. The default fetch below
 * goes through the Camoufox sidecar (open the origin, pass the challenge, run the requests in the cleared page), which is
 * the same browser stack the host adapters use. No second browser, and the Primewire site itself is never scraped: only
 * these two JSON endpoints.
 */
import { WebdlError } from "../types";
import { fetchJsonFromPage, fetchSourceJson } from "./session";
import { cachedLookup, defaultStore, keys } from "../cache";
import { parseProviderJson, type JsonFetch, type SourceProvider, type SourceQuery, type SourceLink, type SourceServer } from "./types";

export const DEFAULT_SOURCE_URL = "https://primesrc.me/api/v1";

/** Read at call time so a test (or a deployment) can point at another mirror. */
export function sourceBaseUrl(): string {
  return (process.env.WEB_DL_SOURCE_URL || DEFAULT_SOURCE_URL).replace(/\/+$/, "");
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

export function primesrcLinkUrl(key: string, base = sourceBaseUrl()): string {
  return `${base}/l?key=${encodeURIComponent(key)}`;
}

interface RawServer {
  name?: unknown;
  key?: unknown;
  quality?: unknown;
  file_name?: unknown;
  file_size?: unknown;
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
    const url = primesrcSearchUrl(query);
    const base = sourceBaseUrl();
    return cachedLookup<SourceServer[]>({
      kind: "source",
      key: keys.source(query, base),
      name: "source",
      store: opts.store ?? defaultStore(),
      // An empty server list is never kept: a source that was down must be asked again.
      keep: (servers) => servers.length > 0,
      produce: async () => {
        const res = await fetchJson(url);
        // `{ servers: [...] }` is what it answers today; a bare array of server rows is accepted too.
        const data = parseProviderJson<{ servers?: RawServer[] } | RawServer[]>(res, `source lookup (${query.type})`, url);
        const raw = Array.isArray(data) ? data : Array.isArray(data?.servers) ? data.servers : [];
        const servers: SourceServer[] = [];
        for (const s of raw) {
          const name = text(s.name);
          const key = text(s.key);
          // A row without a name or a key cannot be resolved: skip it, keep the rest.
          if (!name || !key) continue;
          servers.push({
            name,
            key,
            quality: text(s.quality),
            fileName: text(s.file_name),
            fileSize: text(s.file_size),
          });
        }
        return servers;
      },
    });
  },

  async link(key, opts = {}) {
    const url = primesrcLinkUrl(key);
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
