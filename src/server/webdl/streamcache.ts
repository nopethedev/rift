/**
 * A small local cache for one on-demand web playback session.
 *
 * The player asks for ranges. The first `WEB_DL_STREAM_PREFETCH` bytes are fetched when the session starts, so playback
 * begins without waiting for the whole file. Every range the player asks for that is not cached is fetched from the host
 * then and kept as its own file (`r-<start>-<end>.bin`), so a seek costs only the range it asks for. While the player
 * plays in order, the cached region grows forward in the background, up to `WEB_DL_STREAM_CACHE_MB`. A range that would
 * push the cache over the cap trims the oldest ranges first and never the range being played.
 *
 * A session is idle when no range request and no heartbeat arrive for `WEB_DL_STREAM_IDLE_MS` milliseconds; the idle
 * sweep then deletes its files. The same sweep runs once when this module loads, for caches a crash left behind.
 */
import "server-only";
import { createReadStream } from "node:fs";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureDir, ensureWritableDir, isChildDir } from "@shared/ensure-dir";

const MB = 1024 * 1024;
const DEFAULT_PREFETCH = 4 * MB;
const DEFAULT_CAP_MB = 512;
const DEFAULT_IDLE_MS = 10 * 60_000;
const EXTEND_MIN_GAP = MB; // start the next background range when the player is this close to the cached end

export interface Range {
  start: number;
  end: number;
  /** Bytes on disk (end - start + 1 unless a partial write was cut short). */
  bytes: number;
  /** When the range was fetched: the trim order. */
  at: number;
}

interface Meta {
  version: 1;
  url: string;
  headers: Record<string, string>;
  total: number;
  contentType: string;
  ranges: Range[];
  createdAt: string;
}

export interface CacheSession {
  id: string;
  /** The shared cache root this session folder sits in: cleanup never deletes the root or a parent of it. */
  root: string;
  dir: string;
  url: string;
  headers: Record<string, string>;
  total: number;
  contentType: string;
  ranges: Range[];
  bytes: number;
  lastSeen: number;
  /** The range of the request being served now: trimming never removes it. */
  playing: { start: number; end: number } | null;
  extending: boolean;
  /** Range fetches run one at a time per session, so the same gap is never fetched twice. */
  chain: Promise<void>;
  capBytes: number;
  prefetchBytes: number;
  idleMs: number;
  created: number;
  /** Set when the session is deleted: a background extend must stop instead of re-creating the folder. */
  stopped?: boolean;
}

const sessions = new Map<string, CacheSession>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let bootDone = false;

const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const n = raw === undefined || raw === "" ? fallback : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

export const prefetchBytes = () => envInt("WEB_DL_STREAM_PREFETCH", DEFAULT_PREFETCH);
export const capBytes = () => envInt("WEB_DL_STREAM_CACHE_MB", DEFAULT_CAP_MB) * MB;
export const idleMs = () => envInt("WEB_DL_STREAM_IDLE_MS", DEFAULT_IDLE_MS);

export const cacheRoot = (downloadDir: string) => path.join(downloadDir, "temp", "streams");

/** True only when `dir` is one session folder directly under `root` (never the shared root or a parent of it). */
export function isCacheSessionDir(root: string, dir: string): boolean {
  return isChildDir(root, dir);
}

/** Delete one session folder; never the shared `temp/streams` root or a parent (a bad dir argument is ignored). */
export async function removeCacheSessionDir(root: string, dir: string): Promise<void> {
  if (!isCacheSessionDir(root, dir)) return;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Create the shared cache root and one session folder recursively, so missing `downloads/`, `temp/` or `streams/`
 * parents are recreated on every play. A failure names the folder and what to check (read-only mount, owner, MEDIA_PATH).
 */
export async function ensureCacheSessionDir(root: string, id: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid on-demand cache session id "${id}".`);
  const dir = path.join(root, id);
  if (!isCacheSessionDir(root, dir)) throw new Error(`Invalid on-demand cache folder "${dir}".`);
  const prefix = "Cannot create the on-demand cache folder";
  await ensureWritableDir(root, prefix);
  await ensureWritableDir(dir, prefix);
  return dir;
}

const rangeFile = (dir: string, r: Range) => path.join(dir, `r-${r.start}-${r.end}.bin`);
const metaFile = (dir: string) => path.join(dir, "meta.json");

const fmt = (n: number) => `${(n / MB).toFixed(1)} MB`;
const log = (msg: string) => console.log(`[ondemand] ${msg}`);

function sweepTimerStart() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => void sweepIdle(sessions, Date.now()), 15_000);
  sweepTimer.unref?.();
}

/** Parse `bytes=start-end` (end optional). Returns null when the header is absent or not a single range. */
export function parseRange(
  header: string | null,
  total: number,
): { start: number; end: number; open: boolean } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const open = m[2] === "";
  const end = open ? total - 1 : Math.min(Number(m[2]), total - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) return null;
  return { start, end, open };
}

/** The pieces of [start, end] that are not cached yet, in order. */
export function gapsFor(ranges: Range[], start: number, end: number): Array<{ start: number; end: number }> {
  const gaps: Array<{ start: number; end: number }> = [];
  let cursor = start;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  for (const r of sorted) {
    if (r.end < cursor) continue;
    if (r.start > end) break;
    if (r.start > cursor) gaps.push({ start: cursor, end: r.start - 1 });
    cursor = Math.max(cursor, r.end + 1);
    if (cursor > end) break;
  }
  if (cursor <= end) gaps.push({ start: cursor, end });
  return gaps;
}

/**
 * The cached pieces that cover [start, end], in order and without overlap: each piece starts where the one before it
 * ended, so a range that a background fetch overlapped is never sent twice (the player would get the wrong byte count).
 */
function piecesFor(
  session: CacheSession,
  start: number,
  end: number,
): Array<{ range: Range; from: number; to: number }> {
  const out: Array<{ range: Range; from: number; to: number }> = [];
  let cursor = start;
  for (const range of [...session.ranges].sort((a, b) => a.start - b.start)) {
    if (range.end < cursor) continue;
    if (range.start > end) break;
    if (range.start > end) break;
    const from = Math.max(cursor, range.start);
    const to = Math.min(end, range.end);
    if (to < from) continue;
    out.push({ range, from, to });
    cursor = to + 1;
    if (cursor > end) break;
  }
  return out;
}

async function saveMeta(session: CacheSession): Promise<void> {
  const meta: Meta = {
    version: 1,
    url: session.url,
    headers: session.headers,
    total: session.total,
    contentType: session.contentType,
    ranges: session.ranges,
    createdAt: new Date(session.created).toISOString(),
  };
  await ensureDir(session.dir, "Cannot create the on-demand cache folder");
  await writeFile(metaFile(session.dir), JSON.stringify(meta)).catch(() => {});
}

async function loadMeta(dir: string): Promise<Meta | null> {
  try {
    const raw = JSON.parse(await readFile(metaFile(dir), "utf8")) as Meta;
    return raw?.version === 1 && typeof raw.total === "number" ? raw : null;
  } catch {
    return null;
  }
}

/** A stopped session must not write: the folder is gone and nothing would ever sweep it again. */
function assertLive(session: CacheSession): void {
  if (session.stopped || sessions.get(session.id) !== session) throw new Error("The cache session was stopped");
}

/** Fetch one range from the host and keep it. The bytes are written to their own file; nothing is buffered twice. */
async function fetchRange(session: CacheSession, start: number, end: number): Promise<void> {
  assertLive(session);
  // Another request may have filled this range while this one waited in the chain.
  if (gapsFor(session.ranges, start, end).length === 0) return;
  const at = Date.now();
  session.playing = { start, end };
  // Make room first: the oldest ranges go, the one being played stays.
  trim(session, end - start + 1, start, end);
  const file = path.join(session.dir, `r-${start}-${end}.bin`);
  const headers: Record<string, string> = { ...session.headers, Range: `bytes=${start}-${end}` };
  // A host that never answers must not hang the player request for ever.
  const res = await fetch(session.url, { headers, redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok || res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`The host answered HTTP ${res.status} for range ${start}-${end}.`);
  }
  await ensureDir(session.dir, "Cannot create the on-demand cache folder");
  const handle = await import("node:fs/promises").then((fs) => fs.open(file, "w"));
  let bytes = 0;
  try {
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        await handle.write(value, 0, value.byteLength, bytes);
        bytes += value.byteLength;
      }
    }
  } finally {
    await handle.close();
  }
  // The session can be stopped while the host is answering: do not keep the bytes of a dead session.
  if (session.stopped) {
    await rm(file, { force: true }).catch(() => {});
    await removeCacheSessionDir(session.root, session.dir);
    throw new Error("The cache session was stopped");
  }
  const range: Range = { start, end: start + bytes - 1, bytes, at };
  session.ranges.push(range);
  session.bytes += bytes;
  log(`cache ${session.id}: host range ${start}-${range.end} (${fmt(bytes)}) kept`);
  await saveMeta(session);
}

/** Delete the oldest ranges until `need` more bytes fit. Never touches the range being played. */
function trim(session: CacheSession, need: number, playStart: number, playEnd: number): void {
  if (session.bytes + need <= session.capBytes) return;
  const next = { start: playStart, end: playEnd };
  // The range being streamed to the player right now is also off limits, not only the one about to be fetched.
  const playing = session.playing;
  const oldest = [...session.ranges].sort((a, b) => a.at - b.at);
  let removed = 0;
  let freed = 0;
  for (const r of oldest) {
    if (session.bytes + need <= session.capBytes) break;
    if (r.end >= next.start && r.start <= next.end) continue;
    if (playing && r.end >= playing.start && r.start <= playing.end) continue;
    session.ranges = session.ranges.filter((x) => x !== r);
    session.bytes -= r.bytes;
    removed += r.bytes;
    freed += 1;
    void rm(rangeFile(session.dir, r), { force: true }).catch(() => {});
  }
  if (removed) log(`cache ${session.id}: cap ${fmt(session.capBytes)} reached, trimmed ${freed} range(s), ${fmt(removed)}`);
}

/** The next bytes after the cached end, so sequential playback stays ahead. */
async function extend(session: CacheSession): Promise<void> {
  if (session.extending) return;
  session.extending = true;
  try {
    while (session.ranges.length) {
      if (session.stopped || sessions.get(session.id) !== session) return;
      const last = Math.max(...session.ranges.map((r) => r.end));
      const next = last + 1;
      if (next >= session.total) return;
      if (session.bytes + 1 > session.capBytes) return; // full: nothing more to keep
      const end = Math.min(session.total - 1, next + session.prefetchBytes - 1);
      const from = next;
      session.chain = session.chain.then(() => fetchRange(session, from, end));
      await session.chain;
      if (session.playing && session.playing.end < next - EXTEND_MIN_GAP) return; // the player is not following
    }
  } catch (e) {
    log(`cache ${session.id}: background extend stopped: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    session.extending = false;
  }
}

export interface StartCacheInput {
  id: string;
  root: string;
  url: string;
  headers?: Record<string, string>;
  total: number;
  contentType?: string;
  prefetch?: number;
  cap?: number;
  idle?: number;
}

/** Start a session and fetch the first bytes so the player can begin. */
export async function startCache(input: StartCacheInput): Promise<CacheSession> {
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
  const session: CacheSession = {
    id: input.id,
    root: input.root,
    dir,
    url: input.url,
    headers: input.headers ?? {},
    total: input.total,
    contentType: input.contentType ?? "video/mp4",
    ranges: [],
    bytes: 0,
    lastSeen: Date.now(),
    playing: null,
    extending: false,
    chain: Promise.resolve(),
    capBytes: input.cap ?? capBytes(),
    prefetchBytes: input.prefetch ?? prefetchBytes(),
    idleMs: input.idle ?? idleMs(),
    created: Date.now(),
  };
  sessions.set(input.id, session);
  if (session.total > 0) {
    const end = Math.min(session.total - 1, session.prefetchBytes - 1);
    const t0 = Date.now();
    try {
      await fetchRange(session, 0, end);
      log(`stream ${session.id}: prefetch ${fmt(session.bytes)} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    } catch (e) {
      log(`stream ${session.id}: prefetch failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    session.playing = null;
  }
  return session;
}

export const getCache = (id: string): CacheSession | undefined => sessions.get(id);

/**
 * The host link was resolved again (its five minutes ran out, or the host refused it): the same file answers on a new URL
 * with new headers, so the ranges already on disk stay valid and only the way to the host changes.
 */
export function retargetCache(id: string, url: string, headers: Record<string, string>): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.url = url;
  s.headers = headers;
  return true;
}

export function touchCache(id: string): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.lastSeen = Date.now();
  return true;
}

/** Delete one session's files now (cancel, stop, idle). */
export async function stopCache(id: string, reason = "stopped"): Promise<void> {
  const s = sessions.get(id);
  if (!s) return;
  s.stopped = true;
  sessions.delete(id);
  const size = s.bytes;
  await removeCacheSessionDir(s.root, s.dir);
  log(`stream ${id}: ${reason} cache deleted (${fmt(size)})`);
}

/**
 * Serve [start, end] from the cache and fetch only what is missing. Returns the response parts so the route can send a
 * plain progressive HTTP answer with Range, Content-Length and Accept-Ranges.
 */
export async function serveCacheRange(
  id: string,
  start: number,
  end: number,
): Promise<{ status: 200 | 206; headers: Record<string, string>; body: ReadableStream<Uint8Array> }> {
  const session = sessions.get(id);
  if (!session) throw new Error("Cache session not found");
  session.lastSeen = Date.now();
  // Stays set while the bytes stream out, so a background extend cannot trim the piece the player is reading.
  const playing = { start, end };
  session.playing = playing;
  // Was the player at the edge of what we had? Only then is it playing in order and worth extending.
  const cachedEnd = session.ranges.length ? Math.max(...session.ranges.map((r) => r.end)) : -1;
  const followingEdge = end >= cachedEnd - EXTEND_MIN_GAP;
  const gaps = gapsFor(session.ranges, start, end);
  if (gaps.length) {
    session.chain = session.chain.then(async () => {
      // Three rounds: a short answer from the host leaves a smaller gap, which the next round fills.
      for (let round = 0; round < 3; round++) {
        const missing = gapsFor(session.ranges, start, end);
        if (!missing.length) return;
        for (const gap of missing) {
          log(`cache ${id}: not cached ${gap.start}-${gap.end}, fetching that range now`);
          await fetchRange(session, gap.start, gap.end);
        }
      }
    });
    await session.chain;
  }
  const pieces = piecesFor(session, start, end);
  const missing = gapsFor(session.ranges, start, end);
  if (missing.length) {
    if (session.playing === playing) session.playing = null;
    throw new Error(`The host sent only part of bytes ${start}-${end} (${missing.length} range(s) still missing).`);
  }

  const streams = pieces.map((p) =>
    createReadStream(rangeFile(session.dir, p.range), { start: p.from - p.range.start, end: p.to - p.range.start }),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let i = 0;
      const next = () => {
        if (i >= streams.length) {
          if (session.playing === playing) session.playing = null;
          controller.close();
          return;
        }
        const stream = streams[i++];
        stream.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
        stream.on("end", next);
        stream.on("error", (e) => controller.error(e));
      };
      next();
    },
    cancel() {
      for (const s of streams) s.destroy();
      if (session.playing === playing) session.playing = null;
    },
  });
  const length = end - start + 1;
  // Sequential playback: grow the cache in the background while the player follows.
  if (!gaps.length && followingEdge) void extend(session);
  return {
    status: start === 0 && end === session.total - 1 ? 200 : 206,
    headers: {
      "content-type": session.contentType,
      "content-length": String(length),
      "content-range": `bytes ${start}-${end}/${session.total}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    },
    body,
  };
}

/**
 * Wait until no range fetch is in flight and the background extend has stopped. The tests use it instead of a sleep, so
 * an assertion never races a prefetch that started a moment ago.
 */
export async function waitCacheIdle(id: string, timeoutMs = 8000): Promise<void> {
  const session = sessions.get(id);
  if (!session) return;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const chain = session.chain;
    await Promise.race([chain.catch(() => {}), new Promise((r) => setTimeout(r, 20))]);
    if (!session.extending && session.chain === chain) return;
    if (Date.now() > deadline) return;
  }
}

/** Delete the caches of sessions with no range request and no heartbeat for their idle limit. */
export async function sweepIdle(map: Map<string, CacheSession> = sessions, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  for (const [id, s] of [...map]) {
    if (now - s.lastSeen < s.idleMs) continue;
    s.stopped = true;
    map.delete(id);
    const size = s.bytes;
    await removeCacheSessionDir(s.root, s.dir);
    log(`stream ${id}: idle ${Math.round((now - s.lastSeen) / 1000)} s: cache deleted (${fmt(size)})`);
    removed.push(id);
  }
  return removed;
}

/** At boot: delete cache folders that a crash left, judged by the age of their meta file. */
export async function bootSweep(root: string, limit?: number): Promise<string[]> {
  const removed: string[] = [];
  const idle = limit ?? idleMs();
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const dir = path.join(root, name);
    if (!isCacheSessionDir(root, dir)) continue;
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) continue;
    const meta = await loadMeta(dir);
    const age = Date.now() - (info.mtimeMs || 0);
    if (age < idle) {
      if (meta) continue;
      continue;
    }
    const size = meta?.ranges?.reduce((n, r) => n + (r.bytes ?? 0), 0) ?? 0;
    await removeCacheSessionDir(root, dir);
    log(`stream ${name}: idle ${Math.round(age / 1000)} s at boot: cache deleted (${fmt(size)})`);
    removed.push(name);
  }
  return removed;
}
