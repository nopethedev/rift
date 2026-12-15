/**
 * Cache for the expensive lookups of the web downloader: source server lists, resolved host links, and TMDb titles.
 *
 * Everything lives in the `WebCache` table, so a restart keeps it. Each entry carries its own expiry, and a failed lookup
 * is never written: a non-200, a challenge page, an empty list, an empty or expired link and an error all throw before the
 * store is touched.
 *
 * Lifetimes: source 7 days (`WEB_DL_SOURCE_TTL_MS`), host link 5 min (`WEB_DL_LINK_TTL_MS`), TMDb 7 days
 * (`WEB_DL_TMDB_TTL_MS`). Expired rows are deleted on read and by the sweep at boot; above `WEB_DL_CACHE_MAX_ROWS`
 * (default 2000) the oldest rows are deleted too.
 */
import "server-only";
import { db } from "@/server/db";
import { webdlConfig } from "./config";

export type WebCacheKind = "source" | "link" | "tmdb";

const HOUR = 3600_000;
const MIN = 60_000;
const DAY = 24 * HOUR;

const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const n = raw === undefined || raw === "" ? fallback : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

export const ttlFor = (kind: WebCacheKind): number =>
  kind === "source"
    ? // The admin page can change this one: the database value wins over WEB_DL_SOURCE_TTL_MS.
      webdlConfig().sourceTtlMs
    : kind === "link"
      ? envInt("WEB_DL_LINK_TTL_MS", 5 * MIN)
      : envInt("WEB_DL_TMDB_TTL_MS", 7 * DAY);

export const maxRows = (): number => envInt("WEB_DL_CACHE_MAX_ROWS", 2000);

export interface CacheRow {
  key: string;
  value: string;
  storedAt: number;
  expiresAt: number;
}

export interface CacheStore {
  get(key: string): Promise<CacheRow | null>;
  put(row: CacheRow): Promise<void>;
  del(key: string): Promise<void>;
  list(): Promise<CacheRow[]>;
}

export const prismaStore: CacheStore = {
  async get(key) {
    const row = await db.webCache.findUnique({ where: { key } }).catch(() => null);
    return row ? { key: row.key, value: row.value, storedAt: row.storedAt.getTime(), expiresAt: row.expiresAt.getTime() } : null;
  },
  async put(row) {
    await db.webCache
      .upsert({
        where: { key: row.key },
        create: { key: row.key, value: row.value, storedAt: new Date(row.storedAt), expiresAt: new Date(row.expiresAt) },
        update: { value: row.value, storedAt: new Date(row.storedAt), expiresAt: new Date(row.expiresAt) },
      })
      .catch(() => {});
  },
  async del(key) {
    await db.webCache.delete({ where: { key } }).catch(() => {});
  },
  async list() {
    const rows = await db.webCache.findMany().catch(() => []);
    return rows.map((r) => ({ key: r.key, value: r.value, storedAt: r.storedAt.getTime(), expiresAt: r.expiresAt.getTime() }));
  },
};

/** A store for unit tests: the same rules, no database. */
export function memoryStore(rows: CacheRow[] = []): CacheStore {
  const map = new Map(rows.map((r) => [r.key, r]));
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async put(row) {
      map.set(row.key, row);
    },
    async del(key) {
      map.delete(key);
    },
    async list() {
      return [...map.values()];
    },
  };
}

/** Unit tests get a throwaway store unless they pass one, so they never read or write the real database. */
export const defaultStore = (): CacheStore => (process.env.VITEST ? memoryStore() : prismaStore);

export interface Hit<T> {
  value: T;
  ageMs: number;
}

/** A fresh entry, or null. An expired entry is deleted here, not served. */
export async function getEntry<T>(key: string, store: CacheStore = prismaStore): Promise<Hit<T> | null> {
  const row = await store.get(key);
  if (!row) return null;
  if (row.expiresAt <= Date.now()) {
    await store.del(key);
    return null;
  }
  try {
    return { value: JSON.parse(row.value) as T, ageMs: Math.max(0, Date.now() - row.storedAt) };
  } catch {
    await store.del(key);
    return null;
  }
}

export async function putEntry<T>(key: string, value: T, ttlMs: number, store: CacheStore = prismaStore): Promise<void> {
  const now = Date.now();
  await store.put({ key, value: JSON.stringify(value), storedAt: now, expiresAt: now + ttlMs });
  await trimRows(store);
}

export const removeEntry = (key: string, store: CacheStore = prismaStore): Promise<void> => store.del(key);

/**
 * Delete expired rows, then the oldest rows above the cap. Returns how many rows were removed. Runs at boot and after a
 * write; the log line is one per sweep, never one per row.
 */
export async function sweepCache(store: CacheStore = prismaStore, now = Date.now()): Promise<number> {
  const rows = await store.list();
  let removed = 0;
  for (const row of rows) {
    if (row.expiresAt <= now) {
      await store.del(row.key);
      removed += 1;
    }
  }
  removed += await trimRows(store);
  if (removed) console.log(`[webdl] cache sweep: removed ${removed} row(s)`);
  return removed;
}

/** Keep at most `maxRows` rows: the oldest go first. */
export async function trimRows(store: CacheStore = prismaStore): Promise<number> {
  const rows = await store.list();
  const over = rows.length - maxRows();
  if (over <= 0) return 0;
  const oldest = [...rows].sort((a, b) => a.storedAt - b.storedAt).slice(0, over);
  for (const row of oldest) await store.del(row.key);
  if (oldest.length) console.log(`[webdl] cache max rows ${maxRows()}: removed ${oldest.length} oldest row(s)`);
  return oldest.length;
}

/** Age for a log line: 8 s, 3 min, 2 h. */
export const fmtAge = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} d`;
};

export interface CachedLookup<T> {
  kind: WebCacheKind;
  key: string;
  /** "source", "host link", "tmdb": used in the hit/miss line. */
  name: string;
  /** Never store a value this returns false for (an empty list, a missing link). */
  keep?: (value: T) => boolean;
  /**
   * A stored entry that fails this is deleted and asked again. Used for an entry written by an older build with another
   * shape: reading it as the current shape would fail on a missing field halfway through the row.
   */
  valid?: (value: T) => boolean;
  store?: CacheStore;
  produce: () => Promise<T>;
}

/**
 * One cached lookup: a fresh entry is returned and logged with its age; a miss is logged, produced, and only kept when
 * `keep` accepts it. A throwing `produce` writes nothing.
 */
export async function cachedLookup<T>(o: CachedLookup<T>): Promise<T> {
  const store = o.store ?? defaultStore();
  const hit = await getEntry<T>(o.key, store);
  if (hit && (!o.valid || o.valid(hit.value))) {
    console.log(`[webdl] ${o.name} cache hit (${fmtAge(hit.ageMs)}): ${o.kind === "link" ? "no browser started" : "no network call"}`);
    return hit.value;
  }
  if (hit) {
    await store.del(o.key);
    console.log(`[webdl] ${o.name} cache drop: the stored entry is not the shape this code reads`);
  }
  console.log(`[webdl] ${o.name} cache miss: ${o.kind === "link" ? "resolving" : "fetching"}`);
  const value = await o.produce();
  if (!o.keep || o.keep(value)) await putEntry(o.key, value, ttlFor(o.kind), store);
  return value;
}

/** Keys: one stable string per request, so the same question never goes out twice. */
export const keys = {
  source: (q: { type: "movie" | "tv"; imdbId?: string; tmdbId?: number; season?: number; episode?: number }, base: string): string => {
    // The id the request really asks by: a movie by its IMDb id when it has one, an episode by its TMDb show id. Both
    // carry the season and the episode, so episode 2 never reads episode 1's list and the same episode never asks twice.
    const id = q.type === "tv" && q.tmdbId ? `tmdb:${q.tmdbId}` : q.imdbId ? `imdb:${q.imdbId}` : `tmdb:${q.tmdbId ?? ""}`;
    const ep = q.type === "tv" ? `:s${q.season ?? ""}:e${q.episode ?? ""}` : "";
    return `source:${base}:${q.type}:${id}${ep}`;
  },
  /**
   * The full lookup (servers plus the route it took), under its own row. The plain list and the lookup have different
   * shapes, so one must never be read as the other.
   */
  sourceLookup: (q: { type: "movie" | "tv"; imdbId?: string; tmdbId?: number; season?: number; episode?: number }, base: string): string =>
    `lookup:${keys.source(q, base)}`,
  link: (pageUrl: string): string => `link:${pageUrl}`,
  tmdb: (type: "movie" | "tv", id: number): string => `tmdb:${type}:${id}`,
};

/** The stored link entry: the media URL, its headers, the kind, and the total the host reported when it was stored. */
export interface CachedLink {
  stream: {
    host: string;
    pageUrl: string;
    kind: "hls" | "mp4" | "mpd";
    url: string;
    masterUrl?: string;
    variants: { url: string; bandwidth?: number; resolution?: string; height?: number }[];
    headers: Record<string, string>;
    durationSec?: number;
    live?: boolean;
    notes: string[];
  };
  total: number;
}

/** Headers for a log: cookie values never go out. */
export const redactedForLog = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, /^cookie$/i.test(k) ? "[redacted]" : v]));
