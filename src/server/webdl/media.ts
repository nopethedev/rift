/**
 * Pure helpers for the host downloader: URL classification, replay headers, HLS playlist parsing.
 * No I/O here except the two `fetch*` helpers, which accept an injectable fetch so tests stay offline.
 */
import type { CapturedRequest, MediaRequest, Variant } from "./types";

export const PLAYLIST_BODY_LIMIT = 512 * 1024;

const EXT = /\.(m3u8|mpd|mp4|m4v|webm|ts)(?:$|[?#])/i;
const SEGMENT_HINT = /(?:^|[/_-])(seg|segment|chunk|frag|part|init)[-_]?\d*/i;
const STATIC_ASSET = /\/(_next\/|static\/|assets\/|__webpack|favicon|\.js$|\.css$|\.png$|\.jpg$|\.svg$)/i;

/** What kind of media URL is this? null = not media. */
export function classifyUrl(raw: string): MediaRequest["kind"] | null {
  let u: URL;
  try {
    u = new URL(raw, "https://example.invalid");
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (STATIC_ASSET.test(u.pathname)) return null;
  const m = EXT.exec(u.pathname);
  if (!m) return null;
  const ext = m[1].toLowerCase();
  if (ext === "m3u8") return "hls";
  if (ext === "mpd") return "mpd";
  if (ext === "mp4" || ext === "m4v" || ext === "webm") return "mp4";
  // ".ts": only a segment when the path looks like one (TypeScript files also end in .ts)
  return SEGMENT_HINT.test(u.pathname) ? "segment" : null;
}

/** Some hosts (DoodStream) serve media from extension-less URLs: fall back to the response content type. */
export function classifyByContentType(contentType?: string): MediaRequest["kind"] | null {
  const ct = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (!ct) return null;
  if (ct.includes("mpegurl")) return "hls";
  if (ct.includes("dash+xml")) return "mpd";
  if (ct === "video/mp4" || ct === "video/webm" || ct === "video/x-m4v") return "mp4";
  if (ct === "video/mp2t") return "segment";
  return null;
}

const KEEP = ["referer", "origin", "cookie", "user-agent", "accept"] as const;

/** Lower-cased subset of request headers that a CDN/edge actually checks when replaying a request. */
export function replayHeaders(headers: Record<string, string>, fallback: { pageUrl?: string; userAgent?: string; cookies?: string } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of KEEP) {
    const v = lower.get(k);
    if (v) out[k.replace(/(^|-)\w/g, (c) => c.toUpperCase())] = v;
  }
  if (!out.Referer && fallback.pageUrl) out.Referer = fallback.pageUrl;
  if (!out.Origin && fallback.pageUrl) {
    try {
      out.Origin = new URL(fallback.pageUrl).origin;
    } catch {
      /* ignore */
    }
  }
  if (!out["User-Agent"] && fallback.userAgent) out["User-Agent"] = fallback.userAgent;
  if (!out.Cookie && fallback.cookies) out.Cookie = fallback.cookies;
  return out;
}

/** Media requests from a capture, best candidates first (master playlists, then variants, then files, then segments). */
export function mediaRequests(requests: CapturedRequest[], ctx: { pageUrl?: string; userAgent?: string; cookies?: string } = {}): MediaRequest[] {
  const out: MediaRequest[] = [];
  for (const r of requests) {
    if (r.status && (r.status < 200 || r.status >= 400)) continue;
    const kind = classifyUrl(r.url) ?? classifyByContentType(contentTypeOf(r));
    if (!kind) continue;
    out.push({ kind, url: r.url, headers: replayHeaders(r.requestHeaders, ctx), body: r.body, at: r.at });
  }
  const rank = (m: MediaRequest) => {
    if (m.kind === "hls") return isMasterPlaylist(m.body) ? 0 : 1;
    if (m.kind === "mpd") return 2;
    if (m.kind === "mp4") return 3;
    return 4;
  };
  return out.sort((a, b) => rank(a) - rank(b) || a.at - b.at);
}

function contentTypeOf(r: CapturedRequest): string | undefined {
  const h = r.responseHeaders ?? {};
  return h["content-type"] ?? h["Content-Type"];
}

export function isMasterPlaylist(body?: string): boolean {
  return !!body && /#EXT-X-STREAM-INF/i.test(body);
}

export function isMediaPlaylist(body?: string): boolean {
  return !!body && /#EXTM3U/i.test(body) && !isMasterPlaylist(body);
}

export function isLivePlaylist(body?: string): boolean {
  if (!body || !isMediaPlaylist(body)) return false;
  return !/#EXT-X-ENDLIST/i.test(body);
}

/** Resolve a URI attribute of a playlist line ("v0/index.m3u8", "https://...", "/hls/x.m3u8"). */
export function resolveUri(base: string, uri: string): string {
  try {
    return new URL(uri, base).toString();
  } catch {
    return uri;
  }
}

/** Variants of an HLS master playlist, highest quality first. */
export function parseMasterPlaylist(text: string, baseUrl: string): Variant[] {
  const lines = text.split(/\r?\n/);
  const out: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    const attrs = line.slice(line.indexOf(":") + 1);
    const res = /RESOLUTION=(\d+)x(\d+)/i.exec(attrs);
    const bw = /(?:AVERAGE-|BANDWIDTH=)(\d+)/i.exec(attrs);
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
    const uri = lines[j]?.trim();
    if (!uri) continue;
    out.push({
      url: resolveUri(baseUrl, uri),
      bandwidth: bw ? Number(bw[1]) : undefined,
      resolution: res ? `${res[1]}x${res[2]}` : undefined,
      height: res ? Number(res[2]) : undefined,
    });
  }
  return out.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
}

export interface MediaSegment {
  url: string;
  duration: number;
  /** #EXT-X-MAP init segment that applies to this segment, resolved against the playlist URL. */
  map?: string;
}

export interface MediaPlaylist {
  segments: MediaSegment[];
  /** #EXT-X-MEDIA-SEQUENCE, 0 when absent. Changes when the playlist is rebuilt. */
  mediaSequence: number;
  hasEndlist: boolean;
  /** First #EXT-X-MAP init segment URL (fragmented MP4 HLS), when present. */
  map?: string;
  /** #EXT-X-KEY METHOD when it is not NONE. Encrypted playlists are refused by the downloader. */
  encryption?: string;
  /** True when a segment uses #EXT-X-BYTERANGE (not supported by the downloader). */
  byteRange?: boolean;
}

/** Value of one attribute in an HLS attribute list (quoted or unquoted). */
function attr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|,)\\s*${name}=(?:"([^"]*)"|([^,]*))`, "i");
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? "").trim() : undefined;
}

/** Segments of a media playlist in order (relative URIs resolved against the playlist URL). */
export function parseMediaPlaylist(text: string, baseUrl: string): MediaPlaylist {
  const lines = text.split(/\r?\n/);
  const segments: MediaSegment[] = [];
  let duration = 0;
  let sequence = 0;
  let currentMap: string | undefined;
  let encryption: string | undefined;
  let byteRange = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const seq = /^#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i.exec(line);
    if (seq) sequence = Number(seq[1]);
    const map = /^#EXT-X-MAP:/i.exec(line);
    if (map) {
      const uri = attr(line.slice(line.indexOf(":") + 1), "URI");
      if (uri) currentMap = resolveUri(baseUrl, uri);
      continue;
    }
    const key = /^#EXT-X-KEY:/i.exec(line);
    if (key) {
      const method = attr(line.slice(line.indexOf(":") + 1), "METHOD");
      if (method && method.toUpperCase() !== "NONE") encryption = method.toUpperCase();
      continue;
    }
    if (/^#EXT-X-BYTERANGE:/i.test(line)) {
      byteRange = true;
      continue;
    }
    const inf = /^#EXTINF:\s*([\d.]+)/i.exec(line);
    if (inf) {
      duration = Number(inf[1]);
      continue;
    }
    if (line.startsWith("#")) continue;
    segments.push({ url: resolveUri(baseUrl, line), duration, ...(currentMap ? { map: currentMap } : {}) });
    duration = 0;
  }
  const firstMap = segments.find((s) => s.map)?.map;
  return {
    segments,
    mediaSequence: sequence,
    hasEndlist: /#EXT-X-ENDLIST/i.test(text),
    ...(firstMap ? { map: firstMap } : {}),
    ...(encryption ? { encryption } : {}),
    ...(byteRange ? { byteRange: true } : {}),
  };
}

/** Default audio rendition URI from an HLS master playlist, or null when the variant carries its own audio. */
export function parseMasterAudioUrl(text: string, baseUrl: string): string | null {
  let first: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^#EXT-X-MEDIA:/i.test(line)) continue;
    const attrs = line.slice(line.indexOf(":") + 1);
    if ((attr(attrs, "TYPE") ?? "").toUpperCase() !== "AUDIO") continue;
    const uri = attr(attrs, "URI");
    if (!uri) continue;
    const url = resolveUri(baseUrl, uri);
    if ((attr(attrs, "DEFAULT") ?? "").toUpperCase() === "YES") return url;
    first ??= url;
  }
  return first;
}

/** Total duration of a VOD media playlist (sum of #EXTINF), or null when it is live / unparsable. */
export function playlistDuration(text: string): number | null {
  let total = 0;
  let seen = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^#EXTINF:\s*([\d.]+)/.exec(line.trim());
    if (m) {
      total += Number(m[1]);
      seen = true;
    }
  }
  return seen ? Math.round(total * 1000) / 1000 : null;
}

/** ffmpeg `-headers` value: CRLF-joined, minus the user agent (that has its own flag). */
export function ffmpegHeaderBlock(headers: Record<string, string>): string | null {
  const lines = Object.entries(headers)
    .filter(([k]) => k.toLowerCase() !== "user-agent")
    .map(([k, v]) => `${k}: ${v}`);
  return lines.length ? lines.join("\r\n") + "\r\n" : null;
}

/** Fetch a playlist with the replay headers (10 s timeout). Errors are returned, never thrown. */
export async function fetchPlaylist(url: string, headers: Record<string, string>, init: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<{ ok: boolean; status: number; body: string; error?: string }> {
  const f = init.fetchImpl ?? fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), init.timeoutMs ?? 10_000);
  try {
    const r = await f(url, { headers, signal: ac.signal, redirect: "follow" });
    const body = (await r.text()).slice(0, PLAYLIST_BODY_LIMIT);
    return { ok: r.ok, status: r.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: "", error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}
