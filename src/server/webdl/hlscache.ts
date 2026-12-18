/**
 * On-demand HLS cache for one web playback session.
 *
 * The player asks for a master/media playlist and then only the segments it needs. The entry playlist and the first
 * media segment are fetched when the session starts, so playback begins without waiting for the whole stream. Every
 * playlist URI is rewritten to a local proxy URL; a seek asks for a different segment, and only that segment is fetched
 * from the host. Segments are kept on disk up to `WEB_DL_STREAM_CACHE_MB`; the oldest segments are trimmed first and the
 * segment being served is never removed.
 *
 * The idle sweep deletes the session folder after `WEB_DL_STREAM_IDLE_MS` without a request or heartbeat, the same
 * lifecycle as the MP4 range cache in `streamcache.ts`.
 */
import "server-only";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureDir } from "@shared/ensure-dir";
import {
  bootSweep,
  capBytes,
  ensureCacheSessionDir,
  idleMs,
  parseRange,
  prefetchBytes,
  removeCacheSessionDir,
} from "./streamcache";
import { isMasterPlaylist, parseMasterPlaylist, parseMediaPlaylist, resolveUri } from "./media";

const MB = 1024 * 1024;

interface CachedPlaylist {
  /** Playlist text with every URI replaced by a local proxy URL. */
  text: string;
  /** The upstream playlist text, used to find the first variant and segment for the prefetch. */
  original: string;
  /** Final URL after redirects: relative URIs resolve against this. */
  baseUrl: string;
  contentType: string;
  at: number;
}

interface CachedResource {
  file: string;
  bytes: number;
  contentType: string;
  at: number;
}

export interface HlsCacheSession {
  id: string;
  /** The shared cache root this session folder sits in: cleanup never deletes the root or a parent of it. */
  root: string;
  dir: string;
  entryUrl: string;
  headers: Record<string, string>;
  playlists: Map<string, CachedPlaylist>;
  resources: Map<string, CachedResource>;
  /** Opaque local token -> upstream URL. */
  urls: Map<string, string>;
  tokens: Map<string, string>;
  nextToken: number;
  bytes: number;
  lastSeen: number;
  capBytes: number;
  prefetchBytes: number;
  idleMs: number;
  created: number;
  stopped?: boolean;
  inflight: Map<string, Promise<void>>;
  /** Upstream URLs fetched by the start prefetch, for the log and the tests. */
  prefetched: string[];
}

export interface StartHlsCacheInput {
  id: string;
  root: string;
  /** Entry playlist: a master playlist when there is one, else the media playlist. */
  url: string;
  headers?: Record<string, string>;
  cap?: number;
  idle?: number;
}

const sessions = new Map<string, HlsCacheSession>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let bootDone = false;

const fmt = (n: number) => `${(n / MB).toFixed(1)} MB`;
const log = (msg: string) => console.log(`[ondemand] ${msg}`);

const hash = (value: string) => createHash("sha1").update(value).digest("hex").slice(0, 20);

function sweepTimerStart() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => void sweepIdleHls(sessions, Date.now()), 15_000);
  sweepTimer.unref?.();
}

function assertLive(session: HlsCacheSession): void {
  if (session.stopped || sessions.get(session.id) !== session) throw new Error("The cache session was stopped");
}

function tokenFor(session: HlsCacheSession, url: string): string {
  const existing = session.tokens.get(url);
  if (existing) return existing;
  const token = `u${++session.nextToken}`;
  session.tokens.set(url, token);
  session.urls.set(token, url);
  return token;
}

function localUrl(session: HlsCacheSession, url: string): string {
  return `/api/ondemand/web/${encodeURIComponent(session.id)}/hls?u=${encodeURIComponent(tokenFor(session, url))}`;
}

/** Rewrite every segment, variant, key, map and subtitle URI to the local proxy. */
export function rewriteHlsPlaylist(session: Pick<HlsCacheSession, "id" | "urls" | "tokens" | "nextToken">, text: string, baseUrl: string): string {
  const rewrite = (raw: string): string => {
    const resolved = resolveUri(baseUrl, raw);
    if (!/^https?:/i.test(resolved)) return raw;
    return localUrl(session as HlsCacheSession, resolved);
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI=(["'])([^"']+)\1/gi, (_m, quote: string, uri: string) => `URI=${quote}${rewrite(uri)}${quote}`);
      }
      return rewrite(trimmed);
    })
    .join("\n");
}

async function fetchUpstream(session: HlsCacheSession, url: string): Promise<Response> {
  return fetch(url, {
    headers: session.headers,
    redirect: "follow",
    signal: AbortSignal.timeout(60_000),
  });
}

async function ensurePlaylist(session: HlsCacheSession, url: string): Promise<CachedPlaylist> {
  assertLive(session);
  const cached = session.playlists.get(url);
  if (cached) return cached;
  const key = `p:${url}`;
  const running = session.inflight.get(key);
  if (running) {
    await running;
    const after = session.playlists.get(url);
    if (after) return after;
  }
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  session.inflight.set(key, done);
  try {
    const res = await fetchUpstream(session, url);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`The host answered HTTP ${res.status} for ${url}.`);
    }
    const original = await res.text();
    assertLive(session);
    const baseUrl = res.url || url;
    const contentType = res.headers.get("content-type") || "application/vnd.apple.mpegurl";
    const entry: CachedPlaylist = {
      text: rewriteHlsPlaylist(session, original, baseUrl),
      original,
      baseUrl,
      contentType,
      at: Date.now(),
    };
    session.playlists.set(url, entry);
    return entry;
  } finally {
    session.inflight.delete(key);
    resolveDone();
  }
}

function guessContentType(url: string): string {
  let pathname = "";
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = url.toLowerCase();
  }
  if (pathname.endsWith(".ts")) return "video/mp2t";
  if (pathname.endsWith(".m4s") || pathname.endsWith(".mp4") || pathname.endsWith(".m4v")) return "video/mp4";
  if (pathname.endsWith(".vtt")) return "text/vtt";
  if (pathname.endsWith(".key")) return "application/octet-stream";
  return "application/octet-stream";
}

function trim(session: HlsCacheSession, need: number, currentUrl: string): void {
  if (session.bytes + need <= session.capBytes) return;
  const oldest = [...session.resources.entries()].sort((a, b) => a[1].at - b[1].at);
  let removed = 0;
  let count = 0;
  for (const [url, resource] of oldest) {
    if (session.bytes + need <= session.capBytes) break;
    if (url === currentUrl) continue;
    session.resources.delete(url);
    session.bytes -= resource.bytes;
    removed += resource.bytes;
    count += 1;
    void rm(resource.file, { force: true }).catch(() => {});
  }
  if (removed) log(`hls ${session.id}: cap ${fmt(session.capBytes)} reached, trimmed ${count} segment(s), ${fmt(removed)}`);
}

async function ensureResource(
  session: HlsCacheSession,
  url: string,
): Promise<{ playlist?: CachedPlaylist; resource?: CachedResource }> {
  assertLive(session);
  const cachedPlaylist = session.playlists.get(url);
  if (cachedPlaylist) return { playlist: cachedPlaylist };
  const cachedResource = session.resources.get(url);
  if (cachedResource) return { resource: cachedResource };
  const key = `r:${url}`;
  const running = session.inflight.get(key);
  if (running) {
    await running;
    const playlist = session.playlists.get(url);
    if (playlist) return { playlist };
    const resource = session.resources.get(url);
    if (resource) return { resource };
  }
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  session.inflight.set(key, done);
  try {
    const res = await fetchUpstream(session, url);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`The host answered HTTP ${res.status} for ${url}.`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    assertLive(session);
    const baseUrl = res.url || url;
    const contentType = res.headers.get("content-type") || guessContentType(url);
    const head = buf.subarray(0, 32).toString("utf8");
    const looksPlaylist =
      /mpegurl/i.test(contentType) || /\.m3u8(?:$|[?#])/i.test(url) || /^\uFEFF?#EXTM3U/.test(head);
    if (looksPlaylist) {
      const original = buf.toString("utf8");
      const entry: CachedPlaylist = {
        text: rewriteHlsPlaylist(session, original, baseUrl),
        original,
        baseUrl,
        contentType: contentType || "application/vnd.apple.mpegurl",
        at: Date.now(),
      };
      session.playlists.set(url, entry);
      return { playlist: entry };
    }
    trim(session, buf.length, url);
    await ensureDir(session.dir, "Cannot create the on-demand cache folder");
    const file = path.join(session.dir, `seg-${hash(url)}.bin`);
    await writeFile(file, buf);
    if (session.stopped) {
      await rm(file, { force: true }).catch(() => {});
      await removeCacheSessionDir(session.root, session.dir);
      throw new Error("The cache session was stopped");
    }
    const resource: CachedResource = { file, bytes: buf.length, contentType, at: Date.now() };
    session.resources.set(url, resource);
    session.bytes += buf.length;
    log(`hls ${session.id}: segment ${fmt(buf.length)} kept (${session.resources.size} cached, ${fmt(session.bytes)})`);
    return { resource };
  } finally {
    session.inflight.delete(key);
    resolveDone();
  }
}

/** Start a session: fetch the entry playlist and the first media segment, so playback can begin at once. */
export async function startHlsCache(input: StartHlsCacheInput): Promise<HlsCacheSession> {
  if (!bootDone) {
    bootDone = true;
    await bootSweep(input.root).catch(() => {});
  }
  sweepTimerStart();
  const existing = sessions.get(input.id);
  if (existing) {
    // Every play (and every resume) makes sure its folders exist again, even after an external clean-up.
    await ensureCacheSessionDir(input.root, input.id);
    return existing;
  }
  const dir = await ensureCacheSessionDir(input.root, input.id);
  const session: HlsCacheSession = {
    id: input.id,
    root: input.root,
    dir,
    entryUrl: input.url,
    headers: input.headers ?? {},
    playlists: new Map(),
    resources: new Map(),
    urls: new Map(),
    tokens: new Map(),
    nextToken: 0,
    bytes: 0,
    lastSeen: Date.now(),
    capBytes: input.cap ?? capBytes(),
    prefetchBytes: prefetchBytes(),
    idleMs: input.idle ?? idleMs(),
    created: Date.now(),
    inflight: new Map(),
    prefetched: [],
  };
  sessions.set(input.id, session);
  let entry: CachedPlaylist;
  try {
    entry = await ensurePlaylist(session, input.url);
  } catch (e) {
    await stopHlsCache(input.id, "failed");
    throw e;
  }
  try {
    let media = entry;
    if (isMasterPlaylist(entry.original)) {
      const variants = parseMasterPlaylist(entry.original, entry.baseUrl);
      if (variants.length) media = await ensurePlaylist(session, variants[0].url);
    }
    const first = parseMediaPlaylist(media.original, media.baseUrl).segments[0]?.url;
    if (first) {
      const t0 = Date.now();
      await ensureResource(session, first);
      session.prefetched.push(first);
      log(`hls ${session.id}: prefetch ${fmt(session.bytes)} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    }
  } catch (e) {
    log(`hls ${session.id}: prefetch failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return session;
}

export const getHlsCache = (id: string): HlsCacheSession | undefined => sessions.get(id);
export const hlsCacheBytes = (id: string): number => sessions.get(id)?.bytes ?? 0;

export function touchHlsCache(id: string): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.lastSeen = Date.now();
  return true;
}

/** The host link was resolved again: keep cached segments, drop old playlist text so the next request gets fresh URLs. */
export function retargetHlsCache(id: string, url: string, headers: Record<string, string>): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.entryUrl = url;
  s.headers = headers;
  s.playlists.clear();
  return true;
}

export async function stopHlsCache(id: string, reason = "stopped"): Promise<void> {
  const s = sessions.get(id);
  if (!s) return;
  s.stopped = true;
  sessions.delete(id);
  const size = s.bytes;
  await removeCacheSessionDir(s.root, s.dir);
  log(`hls ${id}: ${reason} cache deleted (${fmt(size)})`);
}

export interface HlsResponse {
  status: 200 | 206;
  headers: Record<string, string>;
  body: string | Buffer;
}

/** The entry playlist, rewritten to local proxy URLs. */
export async function serveHlsPlaylist(id: string): Promise<HlsResponse> {
  const session = sessions.get(id);
  if (!session) throw new Error("HLS cache session not found");
  session.lastSeen = Date.now();
  const entry = await ensurePlaylist(session, session.entryUrl);
  return {
    status: 200,
    headers: {
      "content-type": "application/vnd.apple.mpegurl",
      "cache-control": "no-store",
    },
    body: entry.text,
  };
}

/** One playlist or segment by its local token. Only URLs discovered in a playlist are reachable. */
export async function serveHlsResource(id: string, token: string, rangeHeader: string | null): Promise<HlsResponse> {
  const session = sessions.get(id);
  if (!session) throw new Error("HLS cache session not found");
  session.lastSeen = Date.now();
  const url = session.urls.get(token);
  if (!url) throw Object.assign(new Error("HLS resource not found"), { status: 404 });
  let playlist = session.playlists.get(url);
  let resource = session.resources.get(url);
  if (!playlist && !resource) {
    const got = await ensureResource(session, url);
    playlist = got.playlist;
    resource = got.resource;
  }
  if (playlist) {
    return {
      status: 200,
      headers: {
        "content-type": "application/vnd.apple.mpegurl",
        "cache-control": "no-store",
      },
      body: playlist.text,
    };
  }
  if (!resource) throw Object.assign(new Error("HLS resource not found"), { status: 404 });
  const data = await readFile(resource.file);
  const total = data.length;
  const asked = rangeHeader ? parseRange(rangeHeader, total) : null;
  if (rangeHeader && !asked) throw Object.assign(new Error("Only a single byte range is supported"), { status: 416 });
  const start = asked?.start ?? 0;
  const end = asked?.end ?? total - 1;
  const body = data.subarray(start, end + 1);
  return {
    status: asked ? 206 : 200,
    headers: {
      "content-type": resource.contentType,
      "content-length": String(body.length),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      ...(asked ? { "content-range": `bytes ${start}-${end}/${total}` } : {}),
    },
    body,
  };
}

/** Delete the caches of sessions with no request and no heartbeat for their idle limit. */
export async function sweepIdleHls(map: Map<string, HlsCacheSession> = sessions, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  for (const [id, s] of [...map]) {
    if (now - s.lastSeen < s.idleMs) continue;
    s.stopped = true;
    map.delete(id);
    const size = s.bytes;
    await removeCacheSessionDir(s.root, s.dir);
    log(`hls ${id}: idle ${Math.round((now - s.lastSeen) / 1000)} s: cache deleted (${fmt(size)})`);
    removed.push(id);
  }
  return removed;
}
