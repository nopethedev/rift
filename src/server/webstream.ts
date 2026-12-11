/**
 * On-demand playback from a video host: the stored page URL (`Download.magnet = "webdl:<pageUrl>"`) is resolved with the
 * Camoufox capture, then the stream is proxied to the player with HTTP ranges. Nothing is written to the library, and no
 * torrent is started. Sessions are dropped after a minute without a heartbeat, like torrent streams.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { HttpError } from "./api";
import { getSettings } from "./settings";
import { resolveHostUrl } from "./webdl/resolve";
import type { ResolvedStream } from "./webdl/types";
import { cacheRoot, getCache, parseRange, prefetchBytes, serveCacheRange, startCache, stopCache, touchCache } from "./webdl/streamcache";

export type WebStreamStatus = "resolving" | "ready" | "error";

export interface WebStreamMeta {
  title: string;
  subtitle?: string;
  backPath?: string;
  type?: "movie" | "tv";
  tmdbId?: number;
  season?: number;
  episode?: number;
}

export interface WebStreamView {
  id: string;
  pageUrl: string;
  status: WebStreamStatus;
  error?: string | null;
  name: string;
  fileName: string | null;
  fileSize: number;
  contentType: string | null;
  host: string | null;
  createdAt: string;
  meta: WebStreamMeta | null;
}

interface Session extends WebStreamView {
  ownerId: string;
  stream?: ResolvedStream;
  lastSeen: number;
}

const IDLE_MS = 60_000;
const sessions = new Map<string, Session>();
let sweeper: ReturnType<typeof setInterval> | null = null;

const contentTypeFor = (kind: ResolvedStream["kind"]) =>
  kind === "mp4" ? "video/mp4" : kind === "hls" ? "application/vnd.apple.mpegurl" : "application/dash+xml";

const view = (s: Session): WebStreamView => ({
  id: s.id,
  pageUrl: s.pageUrl,
  status: s.status,
  error: s.error ?? null,
  name: s.name,
  fileName: s.fileName,
  fileSize: s.fileSize,
  contentType: s.contentType,
  host: s.host,
  createdAt: s.createdAt,
  meta: s.meta,
});

const publicView = (s: Session) => view(s);

function sweep() {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastSeen > IDLE_MS) sessions.delete(id);
}

/** Read the full size from one byte of the stream (Content-Range), falling back to Content-Length. */
async function readSize(stream: ResolvedStream): Promise<{ size: number; contentType: string | null }> {
  const res = await fetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-0" },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  const contentType = res.headers.get("content-type");
  const total = /\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
  const size = total ? Number(total[1]) : Number(res.headers.get("content-length") ?? 0);
  await res.body?.cancel().catch(() => {});
  if (!res.ok && res.status !== 206) {
    throw new HttpError(502, `The host answered HTTP ${res.status} for the media file, so its size is not known.`);
  }
  return { size: Number.isFinite(size) ? size : 0, contentType };
}

async function resolve(session: Session) {
  try {
    const { stream } = await resolveHostUrl(session.pageUrl);
    if (stream.kind !== "mp4") {
      throw new HttpError(
        501,
        `This host serves ${stream.kind === "hls" ? "an HLS playlist" : "a DASH manifest"}; on-demand web playback supports a plain MP4 stream. Add it to the library instead.`,
      );
    }
    if (stream.live) throw new HttpError(501, "This is a live stream; it cannot be played on demand.");
    session.stream = stream;
    session.host = stream.host;
    session.contentType = contentTypeFor(stream.kind);
    const { size, contentType } = await readSize(stream);
    session.fileSize = size;
    if (contentType) session.contentType = contentType;
    session.fileName = (() => {
      try {
        return decodeURIComponent(new URL(stream.url).pathname.split("/").pop() || session.name);
      } catch {
        return session.name;
      }
    })();
    session.status = "ready";
    console.log(`[ondemand] web ${session.id}: ${stream.host} -> ${size} byte(s) (${session.contentType ?? "unknown type"})`);
    if (size > 0) {
      const settings = await getSettings();
      await startCache({
        id: session.id,
        root: cacheRoot(settings.downloadDir),
        url: stream.url,
        headers: stream.headers,
        total: size,
        contentType: session.contentType ?? "video/mp4",
      }).catch((e) => console.log(`[ondemand] web ${session.id}: cache start failed: ${e instanceof Error ? e.message : String(e)}`));
    }
  } catch (e) {
    session.status = "error";
    session.error = e instanceof Error ? e.message : String(e);
    console.log(`[ondemand] web ${session.id}: failed on ${session.pageUrl}: ${session.error}`);
  }
}

export function startWebStream(input: { pageUrl: string; meta?: WebStreamMeta; ownerId: string }): WebStreamView {
  if (!sweeper) {
    sweeper = setInterval(sweep, 15_000);
    sweeper.unref?.();
  }
  const id = randomBytes(10).toString("hex");
  const session: Session = {
    id,
    ownerId: input.ownerId,
    pageUrl: input.pageUrl,
    status: "resolving",
    name: input.meta?.title ?? (() => {
      try {
        return new URL(input.pageUrl).hostname;
      } catch {
        return "web host";
      }
    })(),
    fileName: null,
    fileSize: 0,
    contentType: null,
    host: null,
    createdAt: new Date().toISOString(),
    lastSeen: Date.now(),
    meta: input.meta ?? null,
  };
  sessions.set(id, session);
  void resolve(session);
  return publicView(session);
}

export function getWebStream(id: string): WebStreamView {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, "Stream not found");
  return publicView(s);
}

/** Counts as a heartbeat: it also keeps the cache of this session alive. */
export function touchWebStream(id: string): WebStreamView {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, "Stream not found");
  s.lastSeen = Date.now();
  touchCache(id);
  return publicView(s);
}

export const isWebStreamOwner = (id: string, userId: string): boolean => sessions.get(id)?.ownerId === userId;

/** Stop: the cache files go now, not at the next idle sweep. */
export function destroyWebStream(id: string): void {
  sessions.delete(id);
  void stopCache(id, "cancelled");
}

/**
 * One range for the player. Plain progressive HTTP: 206 with Content-Range and Content-Length for a range, 200 for the
 * whole file. The bytes come from the session cache; a range that is not cached yet is fetched then. The upstream request
 * carries the captured Referer / Origin / Cookie / User-Agent.
 */
export async function openWebStream(id: string, range: string | null): Promise<Response> {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, "Stream not found");
  if (s.status === "resolving") throw new HttpError(409, "Stream is not ready yet");
  if (s.status !== "ready" || !s.stream) throw new HttpError(409, s.error ?? "Stream is not ready");
  s.lastSeen = Date.now();
  if (!s.stream || s.fileSize <= 0) throw new HttpError(409, "Stream size is not known");
  if (!getCache(id)) {
    const settings = await getSettings();
    await startCache({
      id,
      root: cacheRoot(settings.downloadDir),
      url: s.stream.url,
      headers: s.stream.headers,
      total: s.fileSize,
      contentType: s.contentType ?? "video/mp4",
    });
  } else {
    touchCache(id);
  }
  const asked = parseRange(range, s.fileSize);
  if (asked === null && range) throw new HttpError(416, "Only a single byte range is supported");
  const start = asked?.start ?? 0;
  // The host caps one answer at a few MB, so an open range is answered in one bounded 206 chunk; the player asks for the
  // next one as it plays. This is plain progressive HTTP, the same thing a CDN does.
  const chunk = prefetchBytes();
  const end = asked && !asked.open ? asked.end : Math.min(s.fileSize - 1, start + chunk - 1);
  try {
    const out = await serveCacheRange(id, start, end);
    return new Response(out.body, { status: out.status, headers: out.headers });
  } catch (e) {
    const status = (e as { status?: number }).status ?? 502;
    throw new HttpError(status, e instanceof Error ? e.message : String(e));
  }
}

/** Bytes of a finished prefetch, for the log and the tests. */
export const streamCacheBytes = (id: string): number => getCache(id)?.bytes ?? 0;
export const streamPrefetchBytes = (): number => prefetchBytes();
