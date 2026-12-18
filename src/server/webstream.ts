/**
 * On-demand playback from a video host: the stored page URL (`Download.magnet = "webdl:<pageUrl>"`) is resolved with the
 * browser capture, then the stream is proxied to the player with HTTP ranges. Nothing is written to the library, and no
 * torrent is started. Sessions are dropped after a minute without a heartbeat, like torrent streams.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { HttpError } from "./api";
import { getSettings } from "./settings";
import { resolveHostUrl } from "./webdl/resolve";
import type { ResolvedStream } from "./webdl/types";
import {
  cacheRoot,
  getCache,
  prefetchBytes,
  retargetCache,
  serveCacheRange,
  startCache,
  stopCache,
  touchCache,
} from "./webdl/streamcache";
import {
  getHlsCache,
  retargetHlsCache,
  serveHlsPlaylist,
  serveHlsResource,
  startHlsCache,
  stopHlsCache,
  touchHlsCache,
} from "./webdl/hlscache";
import { LINK_TTL_MS, planPlayback, refusedLink } from "./webdl/playback";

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
  /** Duration from the HLS media playlist when the host reports one. */
  durationSec: number;
  contentType: string | null;
  host: string | null;
  createdAt: string;
  meta: WebStreamMeta | null;
}

interface Session extends WebStreamView {
  ownerId: string;
  stream?: ResolvedStream;
  /** Candidate host pages in priority order; the first one that resolves wins. */
  pageUrls: string[];
  /** Lazy candidate stream (for example a PrimeSrc lookup only when VidRift fails). */
  candidateLoader?: () => AsyncIterable<string>;
  lastSeen: number;
  /** When the host link in use was resolved: after five minutes it is resolved again once. */
  resolvedAt: number;
  /** The byte after the last one sent to the player (a pause resumes here), or null before the first request. */
  lastByte: number | null;
  /** The host refused the current link: resolve it again before the next byte. */
  stale: boolean;
  deps: WebStreamDeps;
}

/** Every outside call is injectable, so the resume rules are tested without a browser, a database or a host. */
export interface WebStreamDeps {
  /** Resolve the stored host page to a media URL. Production: `resolveHostUrl` (its 5 minute link cache first). */
  resolve?: (pageUrl: string) => Promise<{ stream: ResolvedStream }>;
  /** Read the total size from the host. Production: one ranged byte. */
  size?: (stream: ResolvedStream) => Promise<{ size: number; contentType: string | null }>;
  /** Where the byte cache lives. Production: `<downloadDir>/temp/streams`. */
  cacheRoot?: () => Promise<string>;
  /** Tests pass a clock. */
  now?: () => number;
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
  durationSec: s.stream?.durationSec ?? 0,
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

const rootFor = async (session: Session): Promise<string> =>
  session.deps.cacheRoot ? session.deps.cacheRoot() : cacheRoot((await getSettings()).downloadDir);

function fileNameFrom(url: string, fallback: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || fallback);
  } catch {
    return fallback;
  }
}

async function resolveOne(session: Session, pageUrl: string): Promise<void> {
  const { stream } = await (session.deps.resolve ?? resolveHostUrl)(pageUrl);
  if (stream.kind !== "mp4" && stream.kind !== "hls") {
    throw new HttpError(
      501,
      `This host serves ${stream.kind === "mpd" ? "a DASH manifest" : "an unsupported stream"}; on-demand web playback supports MP4 and HLS streams. Add it to the library instead.`,
    );
  }
  if (stream.live) throw new HttpError(501, "This is a live stream; it cannot be played on demand.");
  session.pageUrl = pageUrl;
  session.stream = stream;
  session.host = stream.host;
  session.contentType = contentTypeFor(stream.kind);
  session.resolvedAt = nowOf(session);
  if (stream.kind === "hls") {
    const entryUrl = stream.masterUrl ?? stream.url;
    session.fileName = fileNameFrom(entryUrl, session.name);
    await startHlsCache({
      id: session.id,
      root: await rootFor(session),
      url: entryUrl,
      headers: stream.headers,
    });
    console.log(`[ondemand] web ${session.id}: ${stream.host} -> HLS (${entryUrl})`);
    session.status = "ready";
    return;
  }
  const { size, contentType } = await (session.deps.size ?? readSize)(stream);
  session.fileSize = size;
  if (contentType) session.contentType = contentType;
  session.fileName = fileNameFrom(stream.url, session.name);
  console.log(`[ondemand] web ${session.id}: ${stream.host} -> ${size} byte(s) (${session.contentType ?? "unknown type"})`);
  if (size > 0) {
    // The first bytes are fetched before the player may ask for any: a request that raced the prefetch could overlap
    // it and send the same bytes twice.
    await startCache({
      id: session.id,
      root: await rootFor(session),
      url: stream.url,
      headers: stream.headers,
      total: size,
      contentType: session.contentType ?? "video/mp4",
    }).catch((e) => console.log(`[ondemand] web ${session.id}: cache start failed: ${e instanceof Error ? e.message : String(e)}`));
  }
  session.status = "ready";
}

async function resolve(session: Session) {
  try {
    let lastError: unknown = null;
    const tried = new Set<string>();
    const attempt = async (pageUrl: string): Promise<boolean> => {
      const url = pageUrl.trim();
      if (!url || tried.has(url)) return false;
      tried.add(url);
      try {
        await resolveOne(session, url);
        return true;
      } catch (e) {
        lastError = e;
        console.log(`[ondemand] web ${session.id}: source ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    };
    if (session.candidateLoader) {
      try {
        for await (const url of session.candidateLoader()) {
          if (await attempt(url)) return;
        }
      } catch (e) {
        lastError = e;
        console.log(`[ondemand] web ${session.id}: candidate list failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    for (const url of session.pageUrls) {
      if (await attempt(url)) return;
    }
    if (!tried.size) throw new HttpError(404, "No web host source for this item.");
    throw lastError ?? new HttpError(502, "No web host source answered.");
  } catch (e) {
    session.status = "error";
    session.error = e instanceof Error ? e.message : String(e);
    console.log(`[ondemand] web ${session.id}: failed on ${session.pageUrl}: ${session.error}`);
  }
}

/** The clock every session uses (tests inject one). */
const nowOf = (s: Session): number => s.deps.now?.() ?? Date.now();

/**
 * Resolve the page again, once: the five minute link cache is gone, or the host refused the link. The bytes are the same
 * file, so the cached ranges stay and only the URL and headers change.
 */
async function refreshLink(s: Session): Promise<ResolvedStream> {
  const { stream } = await (s.deps.resolve ?? resolveHostUrl)(s.pageUrl);
  if (stream.kind !== "mp4" && stream.kind !== "hls") {
    throw new HttpError(501, "This host no longer serves a playable MP4 or HLS stream.");
  }
  s.stream = stream;
  s.host = stream.host;
  s.contentType = contentTypeFor(stream.kind);
  s.resolvedAt = nowOf(s);
  s.stale = false;
  if (stream.kind === "hls") {
    const entryUrl = stream.masterUrl ?? stream.url;
    if (getHlsCache(s.id)) retargetHlsCache(s.id, entryUrl, stream.headers);
    else await startHlsCache({ id: s.id, root: await rootFor(s), url: entryUrl, headers: stream.headers });
  } else {
    retargetCache(s.id, stream.url, stream.headers);
  }
  console.log(`[ondemand] web ${s.id}: host link resolved again for ${stream.host} (${s.pageUrl})`);
  return stream;
}

export interface StartWebStreamInput {
  pageUrl?: string;
  /** Candidate host pages in priority order. */
  pageUrls?: string[];
  /** Lazy candidate stream, used when a source needs a lookup before its page URL is known. */
  candidates?: () => AsyncIterable<string>;
  meta?: WebStreamMeta;
  ownerId: string;
}

export function startWebStream(input: StartWebStreamInput, deps: WebStreamDeps = {}): WebStreamView {
  if (!sweeper) {
    sweeper = setInterval(sweep, 15_000);
    sweeper.unref?.();
  }
  const initial = [...new Set([...(input.pageUrls ?? []), ...(input.pageUrl ? [input.pageUrl] : [])].filter(Boolean))];
  if (!initial.length && !input.candidates) throw new HttpError(400, "A web host page URL is required");
  const id = randomBytes(10).toString("hex");
  const session: Session = {
    id,
    ownerId: input.ownerId,
    pageUrl: initial[0] ?? "",
    pageUrls: initial,
    candidateLoader: input.candidates,
    status: "resolving",
    name: input.meta?.title ?? (() => {
      try {
        return new URL(initial[0] ?? "https://web.invalid").hostname;
      } catch {
        return "web host";
      }
    })(),
    fileName: null,
    fileSize: 0,
    durationSec: 0,
    contentType: null,
    host: null,
    createdAt: new Date().toISOString(),
    lastSeen: Date.now(),
    resolvedAt: 0,
    lastByte: null,
    stale: false,
    deps,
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
  touchHlsCache(id);
  return publicView(s);
}

export const isWebStreamOwner = (id: string, userId: string): boolean => sessions.get(id)?.ownerId === userId;

/** Stop: the cache files go now, not at the next idle sweep. */
export function destroyWebStream(id: string): void {
  sessions.delete(id);
  void stopCache(id, "cancelled");
  void stopHlsCache(id, "cancelled");
}

/**
 * One range for the player. Plain progressive HTTP: 206 with Content-Range and Content-Length for a range, 200 for the
 * whole file. The bytes come from the session cache; a range that is not cached yet is fetched then. The upstream request
 * carries the captured Referer / Origin / Cookie / User-Agent.
 *
 * A pause sends no Range header, so it starts at the byte the player stopped at. A seek sends a Range header, so it starts
 * there. The host link is resolved again only when its five minutes are over or the host refused it.
 */
export async function openWebStream(id: string, range: string | null): Promise<Response> {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, "Stream not found");
  if (s.status === "resolving") throw new HttpError(409, "Stream is not ready yet");
  if (s.status !== "ready" || !s.stream) throw new HttpError(409, s.error ?? "Stream is not ready");
  s.lastSeen = Date.now();
  if (s.stream.kind === "hls") return openHlsPlaylist(s);
  if (!s.stream || s.fileSize <= 0) throw new HttpError(409, "Stream size is not known");

  const plan = planPlayback({
    range,
    total: s.fileSize,
    state: { lastByte: s.lastByte, resolvedAt: s.resolvedAt, stale: s.stale },
    chunk: prefetchBytes(),
    now: nowOf(s),
  });
  if (!plan) {
    throw new HttpError(range ? 416 : 409, range ? "Only a single byte range is supported" : "Stream size is not known");
  }

  let refreshed = false;
  if (plan.reResolve) {
    await refreshLink(s);
    refreshed = true;
  }

  if (!getCache(id)) {
    await startCache({
      id,
      root: await rootFor(s),
      url: s.stream.url,
      headers: s.stream.headers,
      total: s.fileSize,
      contentType: s.contentType ?? "video/mp4",
    });
  } else {
    touchCache(id);
  }

  try {
    let out;
    try {
      out = await serveCacheRange(id, plan.start, plan.end);
    } catch (e) {
      // The host refused the link itself: resolve it again once, then ask for the same bytes.
      if (refreshed || !refusedLink(e)) throw e;
      await refreshLink(s);
      out = await serveCacheRange(id, plan.start, plan.end);
    }
    // The next request without a Range header resumes here, not at byte 0.
    s.lastByte = plan.end + 1;
    if (plan.resumed) console.log(`[ondemand] web ${s.id}: pause resumed at byte ${plan.start} (no Range header)`);
    return new Response(out.body, { status: out.status, headers: out.headers });
  } catch (e) {
    if (refusedLink(e)) s.stale = true;
    const status = (e as { status?: number }).status ?? 502;
    throw new HttpError(status, e instanceof Error ? e.message : String(e));
  }
}

/** The entry HLS playlist, rewritten to local proxy URLs. */
async function openHlsPlaylist(s: Session): Promise<Response> {
  if (!getHlsCache(s.id)) {
    const entryUrl = s.stream!.masterUrl ?? s.stream!.url;
    await startHlsCache({ id: s.id, root: await rootFor(s), url: entryUrl, headers: s.stream!.headers });
  } else {
    touchHlsCache(s.id);
  }
  let refreshed = false;
  if (s.stale || nowOf(s) - s.resolvedAt >= LINK_TTL_MS) {
    await refreshLink(s);
    refreshed = true;
  }
  try {
    let out;
    try {
      out = await serveHlsPlaylist(s.id);
    } catch (e) {
      if (refreshed || !refusedLink(e)) throw e;
      await refreshLink(s);
      out = await serveHlsPlaylist(s.id);
    }
    const body = typeof out.body === "string" ? out.body : new Uint8Array(out.body);
    return new Response(body, { status: out.status, headers: out.headers });
  } catch (e) {
    if (refusedLink(e)) s.stale = true;
    const status = (e as { status?: number }).status ?? 502;
    throw new HttpError(status, e instanceof Error ? e.message : String(e));
  }
}

/** One HLS playlist or segment by its local token. A seek asks for a different segment; only that one is fetched. */
export async function openWebHlsResource(id: string, token: string, range: string | null): Promise<Response> {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, "Stream not found");
  if (s.status === "resolving") throw new HttpError(409, "Stream is not ready yet");
  if (s.status !== "ready" || !s.stream) throw new HttpError(409, s.error ?? "Stream is not ready");
  if (s.stream.kind !== "hls") throw new HttpError(404, "Not an HLS stream");
  s.lastSeen = Date.now();
  touchHlsCache(id);
  if (!getHlsCache(id)) {
    const entryUrl = s.stream.masterUrl ?? s.stream.url;
    await startHlsCache({ id: s.id, root: await rootFor(s), url: entryUrl, headers: s.stream.headers });
  }
  let refreshed = false;
  if (s.stale || nowOf(s) - s.resolvedAt >= LINK_TTL_MS) {
    await refreshLink(s);
    refreshed = true;
  }
  try {
    let out;
    try {
      out = await serveHlsResource(id, token, range);
    } catch (e) {
      if (refreshed || !refusedLink(e)) throw e;
      await refreshLink(s);
      out = await serveHlsResource(id, token, range);
    }
    const body = typeof out.body === "string" ? out.body : new Uint8Array(out.body);
    return new Response(body, { status: out.status, headers: out.headers });
  } catch (e) {
    if (refusedLink(e)) s.stale = true;
    const status = (e as { status?: number }).status ?? 502;
    throw new HttpError(status, e instanceof Error ? e.message : String(e));
  }
}

/** Bytes of a finished prefetch, for the log and the tests. */
export const streamCacheBytes = (id: string): number => getCache(id)?.bytes ?? 0;
export const streamPrefetchBytes = (): number => prefetchBytes();
