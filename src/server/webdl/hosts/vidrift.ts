/**
 * VidRift host adapter.
 *
 * The embed page is the player itself: its HTML carries an inline `embedMeta` JSON with a direct HLS URL (`bigbangUrl`,
 * fallback `bigbangFallback`) and the player JavaScript asks `/api/source/{type}/{id}/...` for the servers it offers.
 * The player may not start a media request before an API lookup finishes (or a Cloudflare challenge stops it), so the
 * adapter prefers a media request the browser really captured and falls back to `embedMeta` in the page HTML. Both end
 * as a normal `ResolvedStream` in the existing download pipeline.
 *
 * `embed.vidrift.net` is the primary embed host. When a Node probe gets no player there (for example a Cloudflare 403),
 * `resolvePageUrl` tries `embed.vidrift.in`, the documented mirror of the same player, before the browser opens the page.
 */
import { classifyByContentType, classifyUrl, isMasterPlaylist, replayHeaders } from "../media";
import type { CapturedRequest, HostAdapter, PickContext, ResolvedStream } from "../types";
import { vidriftMirrorBaseUrl, vidriftMirrorEmbedUrlFrom } from "../sources/vidrift";

export const VIDRIFT_ID = "vidrift";
export const VIDRIFT_DOMAIN = /(^|\.)vidrift\.(?:net|in)$/i;

const META_URL_FIELDS = ["bigbangUrl", "bigbangFallback", "selfhostUrl", "evionUrl", "vexonUrl"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Read the inline `var embedMeta = {...};` JSON from the embed HTML. Balanced braces with string awareness, so a
 * brace inside a title or a URL does not cut the object short. Returns null when there is no readable object.
 */
export function extractEmbedMeta(html: string): Record<string, unknown> | null {
  if (!html) return null;
  const match = /(?:window\.)?embedMeta\s*=\s*/.exec(html);
  if (!match) return null;
  const open = html.indexOf("{", match.index + match[0].length - 1);
  if (open < 0) return null;
  let depth = 0;
  let quote = "";
  let escaped = false;
  const limit = Math.min(html.length, open + 512 * 1024);
  for (let i = open; i < limit; i++) {
    const ch = html[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(html.slice(open, i + 1)) as unknown;
          return isRecord(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** A media URL from embedMeta: absolute http(s), with the stream kind the page's own URL shape proves. */
function mediaUrl(raw: unknown, pageUrl: string): { url: string; kind: "hls" | "mp4" } | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().replace(/\\\//g, "/");
  if (!value) return null;
  let absolute: string;
  try {
    absolute = new URL(value, pageUrl).toString();
  } catch {
    return null;
  }
  if (!/^https?:/i.test(absolute)) return null;
  const kind = classifyUrl(absolute);
  if (kind !== "hls" && kind !== "mp4") return null;
  return { url: absolute, kind };
}

interface MediaCandidate {
  url: string;
  kind: "hls" | "mp4";
  headers?: Record<string, string>;
  note: string;
  master?: boolean;
}

function requestKind(r: CapturedRequest): "hls" | "mp4" | null {
  const ct = r.contentType || r.responseHeaders?.["content-type"] || r.responseHeaders?.["Content-Type"];
  const kind = classifyUrl(r.url) ?? classifyByContentType(ct);
  return kind === "hls" || kind === "mp4" ? kind : null;
}

/** HLS/MP4 requests the browser made, master first, then other HLS, then direct files. */
export function capturedMedia(ctx: PickContext): MediaCandidate[] {
  const out: (MediaCandidate & { order: number; rank: number })[] = [];
  ctx.requests.forEach((r, order) => {
    if (r.status && (r.status < 200 || r.status >= 400)) return;
    if (r.method && r.method.toUpperCase() !== "GET") return;
    const kind = requestKind(r);
    if (!kind) return;
    const master = kind === "hls" && (isMasterPlaylist(r.body) || /master[^/]*\.m3u8(?:$|[?#])/i.test(r.url));
    const headers = replayHeaders(r.requestHeaders, {
      pageUrl: ctx.pageUrl,
      userAgent: ctx.userAgent,
      cookies: ctx.cookies,
    });
    out.push({
      url: r.url,
      kind,
      headers,
      note: `the browser requested this ${kind === "hls" ? "HLS playlist" : "file"}`,
      master,
      order,
      rank: kind === "hls" ? (master ? 0 : 1) : 2,
    });
  });
  return out.sort((a, b) => a.rank - b.rank || a.order - b.order);
}

/** Media streams named in embedMeta (or in its quoted fields when the JSON is cut short). */
export function embedMedia(html: string, pageUrl: string): MediaCandidate[] {
  const out: MediaCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, note: string) => {
    const found = mediaUrl(raw, pageUrl);
    if (!found || seen.has(found.url)) return;
    seen.add(found.url);
    out.push({ ...found, note });
  };

  const meta = extractEmbedMeta(html);
  if (meta) {
    for (const field of META_URL_FIELDS) add(meta[field], `read ${field} from the page's embedMeta JSON`);
    const streams = meta.orionStreams;
    if (Array.isArray(streams)) {
      for (const row of streams) {
        if (!isRecord(row)) continue;
        add(row.url, "read an orionStreams entry from the page's embedMeta JSON");
        add(row.proxyUrl, "read an orionStreams entry from the page's embedMeta JSON");
      }
    }
  }

  // A page cut off after the meta assignment still names its BigBang stream in plain JSON text.
  if (!out.length) {
    for (const field of META_URL_FIELDS) {
      const re = new RegExp(`["']${field}["']\\s*:\\s*["']([^"']+)["']`, "i");
      const m = re.exec(html);
      if (m) add(m[1], `read ${field} from the page HTML`);
    }
  }
  return out;
}

/** Pick a direct HLS/MP4 stream for VidRift from captured requests or the embed page's own config. */
export function pickVidrift(ctx: PickContext): ResolvedStream | null {
  const captured = capturedMedia(ctx);
  const embedded = embedMedia(ctx.html, ctx.finalUrl || ctx.pageUrl);
  const capturedHls = captured.find((c) => c.kind === "hls");
  const metaHls = embedded.find((c) => c.kind === "hls");
  const chosen = capturedHls ?? metaHls ?? captured.find((c) => c.kind === "mp4") ?? embedded.find((c) => c.kind === "mp4");
  if (!chosen) return null;
  const headers =
    chosen.headers ??
    replayHeaders(
      {},
      {
        pageUrl: ctx.pageUrl,
        userAgent: ctx.userAgent,
        cookies: ctx.cookies,
      },
    );
  return {
    host: VIDRIFT_ID,
    pageUrl: ctx.pageUrl,
    kind: chosen.kind,
    url: chosen.url,
    ...(chosen.kind === "hls" ? { masterUrl: chosen.url } : {}),
    variants: [],
    headers,
    notes: [`VidRift: ${chosen.note}`],
  };
}

interface ProbeResult {
  ok: boolean;
  status: number;
  why: string;
}

/** Ask one embed URL for the player HTML. A Cloudflare challenge or a missing `embedMeta` is not a live player. */
async function probeEmbed(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ProbeResult> {
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      headers: { Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const html = await res.text();
    if (res.ok && /embedMeta\s*=/.test(html)) return { ok: true, status: res.status, why: "" };
    const blocked = /<title>\s*(?:just a moment|attention required|access denied)/i.test(html);
    return {
      ok: false,
      status: res.status,
      why: res.ok ? "the page carried no embedMeta player" : blocked || res.status === 403 ? "a Cloudflare challenge" : `HTTP ${res.status}`,
    };
  } catch (e) {
    return { ok: false, status: 0, why: e instanceof Error ? e.message : String(e) };
  }
}

export const vidriftAdapter: HostAdapter = {
  id: VIDRIFT_ID,
  label: "VidRift",
  domains: ["vidrift.net", "embed.vidrift.net", "vidrift.in", "embed.vidrift.in"],
  matches: (url) => VIDRIFT_DOMAIN.test(url.hostname),
  pageUrl: (url) => url.toString(),
  settleMs: 3000,
  resolvePageUrl: async (url, opts) => {
    // Only the `.net` embed has a documented mirror fallback. The mirror itself (or a custom override) is kept as is.
    if (!/(^|\.)vidrift\.net$/i.test(url.hostname)) return { pageUrl: url.toString(), notes: [] };
    const mirror = vidriftMirrorEmbedUrlFrom(url.toString(), vidriftMirrorBaseUrl());
    if (!mirror) return { pageUrl: url.toString(), notes: [] };
    const fetchImpl = opts.fetchImpl ?? fetch;
    const timeoutMs = opts.timeoutMs ?? 8000;
    const primary = await probeEmbed(url.toString(), fetchImpl, timeoutMs);
    if (primary.ok) return { pageUrl: url.toString(), notes: [] };
    const alt = await probeEmbed(mirror, fetchImpl, timeoutMs);
    if (alt.ok) {
      const mirrorHost = new URL(mirror).hostname;
      const got = primary.status ? `HTTP ${primary.status}` : primary.why;
      return {
        pageUrl: mirror,
        notes: [`VidRift: ${url.hostname} gave ${got} (${primary.why}); using ${mirrorHost}, the same player`],
      };
    }
    return null;
  },
  pick: pickVidrift,
};
