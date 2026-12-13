/**
 * The generic engine: one resolver for a video host with no adapter, and the fallback when an adapter picks nothing.
 *
 * No host name is written here. It works from what the browser really saw during the play session (every request, with its
 * content type and size), and from the page's own code when the traffic alone does not say enough. The result ends in the
 * same place as an adapter's: a `ResolvedStream` with the headers the page was asked with.
 *
 * Candidate order: HLS master playlist, HLS media playlist, DASH manifest, a direct mp4/webm file, then a key file or a
 * segment pattern (named in the log, never handed to the downloader: ffmpeg needs a playlist).
 */
import type { CapturedRequest, ResolvedStream, Variant } from "./types";
import {
  classifyByContentType,
  classifyUrl,
  fetchPlaylist,
  isLivePlaylist,
  isMasterPlaylist,
  isMediaPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  playlistDuration,
  replayHeaders,
  resolveUri,
} from "./media";

/** What the browser was looking at: the page, and the headers it made its own requests with. */
export interface GenericContext {
  pageUrl: string;
  finalUrl?: string;
  userAgent?: string;
  cookies?: string;
}

export interface GenericCandidate {
  /** `hls` (master or media), `mpd`, `file`, `segment` (segments only, or a key file). */
  kind: "hls" | "mpd" | "file" | "segment";
  url: string;
  headers: Record<string, string>;
  /** Higher wins. The order is the one the owner asked for: playlists, then DASH, then a file, then leftovers. */
  score: number;
  contentType?: string;
  bytes?: number;
  body?: string;
  /** True when the page's own code produced this URL (unpacked), not a request the browser made. */
  unpacked?: boolean;
  /** Where it was found, for the log: `a request`, `the player config`, `an escaped JSON string`. */
  from: string;
}

/** An uploaded-size number in the owner's words: `812 MB`, `1.4 GB`. */
export const fmtBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "unknown size";
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.round(bytes / 1024)} KB`;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb < 10 ? gb.toFixed(2) : gb.toFixed(1)} GB`;
};

/** `1920x1080` → `1080p`; anything unreadable → null. */
export const heightWords = (height: number | undefined): string | null =>
  height && height >= 144 ? `${height}p` : null;

const contentTypeOf = (r: CapturedRequest): string => (r.contentType ?? "").toLowerCase();

/** The playlists a request's body or content type proves it is. */
function playlistKind(r: CapturedRequest): "master" | "media" | null {
  if (r.body && isMasterPlaylist(r.body)) return "master";
  if (r.body && isMediaPlaylist(r.body)) return "media";
  return null;
}

/**
 * Rank every request of the capture. A master playlist comes first (it leads to every variant), then a media playlist,
 * then DASH, then a whole file, then a key or a lone segment. Within one kind the bigger and longer candidate wins.
 */
export function rankCandidates(requests: CapturedRequest[], ctx: GenericContext): GenericCandidate[] {
  const out: GenericCandidate[] = [];
  for (const r of requests) {
    if (r.status && (r.status < 200 || r.status >= 400)) continue;
    if (r.method && r.method.toUpperCase() !== "GET") continue;
    const ct = contentTypeOf(r);
    const byUrl = classifyUrl(r.url);
    const byType = classifyByContentType(ct);
    const kind = byUrl ?? byType;
    if (!kind) continue;
    const headers = replayHeaders(r.requestHeaders, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
    const playlist = playlistKind(r);
    if (kind === "hls" || playlist) {
      const score = playlist === "master" ? 100 : playlist === "media" ? 92 : 84;
      out.push({ kind: "hls", url: r.url, headers, score, contentType: ct || undefined, bytes: r.bytes, body: r.body, from: "a request" });
      continue;
    }
    if (kind === "mpd") {
      out.push({ kind: "mpd", url: r.url, headers, score: 74, contentType: ct || undefined, bytes: r.bytes, body: r.body, from: "a request" });
      continue;
    }
    if (kind === "mp4") {
      // A real file is at least a few hundred kilobytes; a 2 KB "video" is an error page with a video name.
      const size = r.bytes ?? 0;
      if (size && size < 200 * 1024) continue;
      out.push({ kind: "file", url: r.url, headers, score: 60 + Math.min(10, Math.log10(Math.max(size, 1))), contentType: ct || undefined, bytes: r.bytes, from: "a request" });
      continue;
    }
    // A key file or a segment: it names the stream but cannot be downloaded by itself.
    if (/\.m4s(\?|$)/i.test(r.url) || /\.(ts|m4s)(\?|$)/i.test(r.url) || /\.key(\?|$)/i.test(r.url) || kind === "segment") {
      out.push({ kind: "segment", url: r.url, headers, score: 10, contentType: ct || undefined, bytes: r.bytes, from: "a request" });
    }
  }
  // Bigger direct files first, then the earliest request: a page asks for the master before its variants.
  return out.sort((a, b) => b.score - a.score || (b.bytes ?? 0) - (a.bytes ?? 0));
}

const URL_IN_TEXT = /(?:https?:)?\/\/[^\s"'<>\\)]+?\.(?:m3u8|mpd|mp4|webm)(?:\?[^\s"'<>\\)]*)?/gi;
const B64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;

/** One pass of Dean Edwards' `eval(function(p,a,c,k,e,d){…})` packing, enough to read the strings back. */
export function unpackPacker(html: string): string[] {
  const m = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/.exec(html);
  if (!m) return [];
  const [, payload, , , words] = m;
  const table = words.split("|");
  const decode = (token: string): string => {
    const n = Number(token);
    return Number.isFinite(n) && table[n] ? table[n] : token;
  };
  const unpacked = payload
    .replace(/\\'/g, "'")
    .replace(/\b([0-9a-zA-Z]+)\b/g, decode);
  return [unpacked];
}

/** URLs the page's own code builds from two or more string parts: `'https://x' + '/hls/' + id + '.m3u8'`. */
export function gluedUrls(html: string): string[] {
  const out: string[] = [];
  const re = /(['"])([^'"]{2,})\1(?:\s*\+\s*(?:(['"])([^'"]{1,})\3|[A-Za-z_$][\w$.]*))+/g;
  for (const m of html.matchAll(re)) {
    // Join every string literal of the expression; a variable in the middle ends the guess.
    const expr = m[0];
    const parts = [...expr.matchAll(/(['"])([^'"]*)\1/g)].map((p) => p[2]);
    if (parts.length < 2) continue;
    const glued = parts.join("");
    if (/\.(m3u8|mpd|mp4|webm)($|\?)/i.test(glued)) out.push(glued);
  }
  return out;
}

/**
 * Every URL the page's own code can hide: escaped JSON, a base64 blob, packer output, or string parts glued together.
 * Nothing here is trusted: the caller confirms a URL with a real fetch before it is used.
 */
export function unpackUrls(html: string, pageUrl: string): { url: string; from: string }[] {
  const found: { url: string; from: string }[] = [];
  const add = (raw: string, from: string) => {
    const url = resolveUri(pageUrl, raw.replace(/\\\//g, "/").replace(/\\u002f/gi, "/").replace(/\\u002F/g, "/"));
    if (/^https?:/i.test(url) && /\.(m3u8|mpd|mp4|webm)($|\?)/i.test(url) && !found.some((f) => f.url === url)) {
      found.push({ url, from });
    }
  };
  if (!html) return found;
  for (const m of html.matchAll(URL_IN_TEXT)) add(m[0], "the page html");
  for (const chunk of [html, ...unpackPacker(html)]) {
    // Escaped JSON: `"file":"https:\/\/cdn\/x\/master.m3u8"`. The slashes are put back before the URL is read.
    const plain = chunk.replace(/\\\//g, "/").replace(/\\u002f/gi, "/");
    for (const m of plain.matchAll(URL_IN_TEXT)) add(m[0], "an escaped JSON string");
    for (const b64 of chunk.match(B64_RUN) ?? []) {
      try {
        const text = Buffer.from(b64, "base64").toString("utf8");
        if (!/[\x20-\x7e]{8}/.test(text)) continue;
        for (const m of text.matchAll(URL_IN_TEXT)) add(m[0], "a base64 blob");
      } catch {
        // not base64, or not text: ignore
      }
    }
    for (const glued of gluedUrls(chunk)) add(glued, "a URL built from parts");
  }
  return found;
}

/** A candidate URL is only real when the host answers it as a playlist or as a video, with the page's own headers. */
async function confirmCandidate(
  url: string,
  headers: Record<string, string>,
  fetchImpl?: typeof fetch,
): Promise<{ kind: "hls" | "mpd" | "file"; body?: string; bytes?: number } | null> {
  const f = fetchImpl ?? fetch;
  try {
    const res = await f(url, { headers, redirect: "follow", signal: AbortSignal.timeout(12_000) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    const length = Number(res.headers.get("content-length") ?? "") || undefined;
    if (/mpegurl|dash\+xml|text\/plain/.test(type) || /\.(m3u8|mpd)($|\?)/i.test(url)) {
      const body = (await res.text()).slice(0, 512 * 1024);
      if (isMasterPlaylist(body) || isMediaPlaylist(body)) return { kind: "hls", body, bytes: length ?? body.length };
      if (/<MPD[\s>]/i.test(body)) return { kind: "mpd", body, bytes: length ?? body.length };
      return null;
    }
    if (/^video\//.test(type) || /\.(mp4|webm)($|\?)/i.test(url)) {
      const range = /bytes \d+-\d+\/(\d+)/i.exec(res.headers.get("content-range") ?? "");
      await res.body?.cancel().catch(() => {});
      return { kind: "file", bytes: range ? Number(range[1]) : length };
    }
    await res.body?.cancel().catch(() => {});
    return null;
  } catch {
    return null;
  }
}

export interface GenericResult {
  stream: ResolvedStream;
  /** What to say in the row: `found hls playlist, 1080p, 214 segments`. */
  sentence: string;
}

/**
 * Pick the best stream the session offered. HLS is followed to its best variant and its segments are counted; a direct
 * file keeps the size the host declared. Returns null when the session held nothing playable.
 */
export async function genericPick(
  capture: { requests: CapturedRequest[]; html?: string; finalUrl?: string; pageUrl?: string; userAgent?: string; cookies?: string },
  opts: { fetchImpl?: typeof fetch; host?: string } = {},
): Promise<GenericResult | null> {
  const ctx: GenericContext = {
    pageUrl: capture.pageUrl ?? capture.finalUrl ?? "",
    finalUrl: capture.finalUrl,
    userAgent: capture.userAgent,
    cookies: capture.cookies,
  };
  const host = opts.host || new URL(ctx.pageUrl).hostname;
  const notes: string[] = [];
  const ranked = rankCandidates(capture.requests, ctx);
  const hidden = unpackUrls(capture.html ?? "", capture.finalUrl || ctx.pageUrl);

  // The page's own code is a lead, not evidence: only a URL the host really answers is used.
  const extra: GenericCandidate[] = [];
  for (const h of hidden) {
    const confirmed = await confirmCandidate(h.url, replayHeaders({}, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies }), opts.fetchImpl);
    if (!confirmed) continue;
    extra.push({
      kind: confirmed.kind === "file" ? "file" : confirmed.kind,
      url: h.url,
      headers: replayHeaders({}, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies }),
      score: confirmed.kind === "hls" ? 88 : confirmed.kind === "mpd" ? 72 : 58,
      body: confirmed.body,
      bytes: confirmed.bytes,
      unpacked: true,
      from: h.from,
    });
  }
  const all = [...extra, ...ranked].sort((a, b) => b.score - a.score || (b.bytes ?? 0) - (a.bytes ?? 0));
  const best = all[0];
  if (!best) return null;

  if (best.unpacked) notes.unshift(`the page hid its stream in ${best.from}; the host confirmed it`);
  if (best.kind === "segment") {
    // Segments alone name a stream but cannot be downloaded: say so, and let the caller report the miss.
    return null;
  }

  const base: ResolvedStream = {
    host,
    pageUrl: ctx.pageUrl,
    kind: best.kind === "mpd" ? "mpd" : best.kind === "hls" ? "hls" : "mp4",
    url: best.url,
    variants: [],
    headers: best.headers,
    notes,
  };

  if (best.kind === "hls") {
    let body = best.body;
    if (!body) {
      const got = await fetchPlaylist(best.url, best.headers, { fetchImpl: opts.fetchImpl });
      if (!got.ok) {
        notes.push(`could not read the playlist (${got.error ?? `HTTP ${got.status}`})`);
        return null;
      }
      body = got.body;
    }
    let target = best.url;
    let mediaBody = body;
    let height: number | undefined;
    if (isMasterPlaylist(body)) {
      const variants: Variant[] = parseMasterPlaylist(body, best.url);
      if (!variants.length) return null;
      base.masterUrl = best.url;
      base.variants = variants;
      target = variants[0].url;
      height = variants[0].height;
      notes.push(`master lists ${variants.length} variant(s); picked ${variants[0].resolution ?? `${Math.round((variants[0].bandwidth ?? 0) / 1000)} kbps`}`);
      const got = await fetchPlaylist(target, best.headers, { fetchImpl: opts.fetchImpl });
      if (got.ok) mediaBody = got.body;
    }
    base.url = target;
    const parsed = parseMediaPlaylist(mediaBody, target);
    if (parsed.segments.length) {
      base.durationSec = playlistDuration(mediaBody) ?? undefined;
      base.live = !parsed.hasEndlist;
      const words = heightWords(height);
      const sentence = `found hls playlist, ${words ?? "unknown quality"}, ${parsed.segments.length} segment${parsed.segments.length === 1 ? "" : "s"}`;
      return { stream: base, sentence };
    }
    if (isLivePlaylist(mediaBody)) {
      base.live = true;
      return { stream: base, sentence: `found live hls playlist, ${heightWords(height) ?? "unknown quality"}` };
    }
    return null;
  }

  if (best.kind === "mpd") {
    if (best.body) {
      const duration = /mediaPresentationDuration="PT([\d.]+)S"/i.exec(best.body);
      if (duration) base.durationSec = Math.round(Number(duration[1]));
    }
    return { stream: base, sentence: `found dash manifest${base.durationSec ? `, ${Math.round(base.durationSec / 60)} min` : ""}` };
  }

  // A direct file. The size the host declared is the one the row shows; the download probes it anyway.
  const size = best.bytes ?? 0;
  const ext = /\.(webm)($|\?)/i.test(best.url) ? "webm" : "mp4";
  return { stream: base, sentence: `found direct ${ext}${size ? `, ${fmtBytes(size)}` : ""}` };
}

/**
 * What the session held, in plain words, when nothing playable was in it: how many requests ran, of which types, and that
 * no playlist and no video file was among them.
 */
export function genericMissSentence(requests: CapturedRequest[], pageUrl: string): string {
  const types = new Map<string, number>();
  for (const r of requests) {
    const key = (r.resourceType ?? (r.contentType ?? "other")).toLowerCase();
    types.set(key, (types.get(key) ?? 0) + 1);
  }
  const order = ["document", "script", "xhr", "fetch", "image", "stylesheet", "media", "font", "other"];
  const named = [...types.entries()]
    .sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99) || b[1] - a[1])
    .slice(0, 4)
    .map(([k, n]) => `${n} ${k}`);
  const what = requests.length
    ? `the page made ${requests.length} request(s) (${named.join(", ")})`
    : "the page made no request at all";
  return `generic engine: ${what}, and no playlist or video file was among them`;
}
