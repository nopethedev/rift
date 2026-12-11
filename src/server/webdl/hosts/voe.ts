/**
 * Voe adapter (voe.sx and its mirrors).
 *
 * The watch page either redirects with a tiny JS `window.location.href = ...` bootstrap or embeds an obfuscated JSON
 * payload in `<script type="application/json">`. The payload is encoded as:
 *   rot13 -> drop junk marker pairs -> base64 -> shift every code point by -3 -> reverse -> base64 -> JSON
 * The JSON holds `source` (HLS master) and `direct_access_url` (MP4). Older pages expose a plain `sources = { hls, mp4 }`.
 *
 * Decoding the page is the reliable path; the network capture is the fallback (and the proof that the player really ran).
 */
import { mediaRequests } from "../media";
import type { HostAdapter, PickContext, ResolvedStream } from "../types";

const DOMAINS = ["voe.sx", "voe.to", "voe.cx", "voe.lol", "voe.si"];

export function rot13(text: string): string {
  let out = "";
  for (const ch of text) {
    const o = ch.charCodeAt(0);
    if (o >= 65 && o <= 90) out += String.fromCharCode(((o - 65 + 13) % 26) + 65);
    else if (o >= 97 && o <= 122) out += String.fromCharCode(((o - 97 + 13) % 26) + 97);
    else out += ch;
  }
  return out;
}

const JUNK = ["@$", "^^", "~@", "%?", "*~", "!!", "#&"];

function b64(s: string): string | null {
  const padded = s.length % 4 ? s + "=".repeat(4 - (s.length % 4)) : s;
  try {
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/** Decode one Voe payload string into whatever JSON it holds (object or array), or null. */
export function decodeVoePayload(raw: string): unknown | null {
  const step1 = rot13(raw);
  let step2 = step1;
  for (const j of JUNK) step2 = step2.split(j).join("");
  // Some page versions leave a few non-base64 characters behind: strip them rather than fail the whole decode.
  const step3 = b64(step2.replace(/[^A-Za-z0-9+/=]/g, ""));
  if (!step3) return null;
  const step4 = [...step3].map((c) => String.fromCharCode(c.charCodeAt(0) - 3)).join("");
  const step5 = [...step4].reverse().join("");
  const step6 = b64(step5.trim());
  if (!step6) return null;
  try {
    return JSON.parse(step6) as unknown;
  } catch {
    // Plain URL instead of JSON: accept it as the payload.
    return step6.trim() || null;
  }
}

function walkUrls(data: unknown, into: { hls: string[]; mp4: string[] }, depth = 0): void {
  if (depth > 6 || data == null) return;
  if (typeof data === "string") {
    for (const m of data.matchAll(/(?:https?:)?\/\/[^\s"']+\.(m3u8|mp4)[^\s"']*/gi)) {
      const url = m[0].startsWith("//") ? `https:${m[0]}` : m[0];
      (m[1].toLowerCase() === "m3u8" ? into.hls : into.mp4).push(url);
    }
    return;
  }
  if (Array.isArray(data)) {
    for (const v of data) walkUrls(v, into, depth + 1);
    return;
  }
  if (typeof data === "object") {
    const o = data as Record<string, unknown>;
    for (const key of ["source", "hls", "direct_access_url", "mp4", "file", "url", "src"]) {
      const v = o[key];
      if (typeof v === "string" && /\.(m3u8|mp4)(\?|$)/i.test(v)) {
        (v.includes(".m3u8") ? into.hls : into.mp4).push(v.startsWith("//") ? `https:${v}` : v);
      }
    }
    for (const v of Object.values(o)) walkUrls(v, into, depth + 1);
  }
}

/** Every HLS/MP4 URL hidden in the page: obfuscated payload first, then plain `sources = {...}` and bare URLs. */
export function extractVoeSources(html: string): { hls: string[]; mp4: string[] } {
  const into = { hls: [] as string[], mp4: [] as string[] };
  for (const m of html.matchAll(/<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim();
    let payload: unknown = raw;
    try {
      payload = JSON.parse(raw);
    } catch {
      /* not JSON: treat the text as the payload */
    }
    if (Array.isArray(payload) && typeof payload[0] === "string") payload = decodeVoePayload(payload[0]);
    else if (typeof payload === "string") payload = decodeVoePayload(payload);
    walkUrls(payload, into);
  }
  const plain = /\bsources\s*=\s*(\{[\s\S]{0,4000}?\})\s*;/.exec(html);
  if (plain) {
    try {
      walkUrls(JSON.parse(plain[1].replace(/'/g, '"')), into);
    } catch {
      walkUrls(plain[1], into);
    }
  }
  if (!into.hls.length && !into.mp4.length) walkUrls(html, into);
  const uniq = (a: string[]) => [...new Set(a)];
  return { hls: uniq(into.hls), mp4: uniq(into.mp4) };
}

export function voePageUrl(url: URL): string {
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (!path) return url.toString();
  if (/^e\//.test(path)) return url.toString();
  return `${url.origin}/e/${path.split("/").pop()}`;
}

export const voeAdapter: HostAdapter = {
  id: "voe",
  label: "Voe",
  domains: DOMAINS,
  matches: (url) => DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
  pageUrl: voePageUrl,
  settleMs: 6000,
  clickText: ["Continue", "I am 18 or older", "Play"],
  pick(ctx: PickContext): ResolvedStream | null {
    const notes: string[] = [];
    const decoded = extractVoeSources(ctx.html);
    const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
    const base = { host: "voe", pageUrl: ctx.pageUrl, notes };

    if (decoded.hls.length) {
      notes.push(`decoded the page payload: HLS master ${new URL(decoded.hls[0]).pathname}`);
      return {
        ...base,
        kind: "hls",
        url: decoded.hls[0],
        masterUrl: decoded.hls[0],
        variants: [],
        headers: { Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, "User-Agent": ctx.userAgent, ...(ctx.cookies ? { Cookie: ctx.cookies } : {}) },
      };
    }
    if (decoded.mp4.length) {
      notes.push("decoded the page payload: direct MP4");
      return {
        ...base,
        kind: "mp4",
        url: decoded.mp4[0],
        variants: [],
        headers: { Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, "User-Agent": ctx.userAgent, ...(ctx.cookies ? { Cookie: ctx.cookies } : {}) },
      };
    }
    const hls = captured.find((m) => m.kind === "hls");
    if (hls) {
      notes.push("the payload did not decode; used the HLS request the player made");
      return {
        ...base,
        kind: "hls",
        url: hls.url,
        masterUrl: hls.url,
        variants: [],
        headers: hls.headers,
      };
    }
    const mp4 = captured.find((m) => m.kind === "mp4");
    if (mp4) {
      notes.push("the payload did not decode; used the MP4 request the player made");
      return { ...base, kind: "mp4", url: mp4.url, variants: [], headers: mp4.headers };
    }
    return null;
  },
};
