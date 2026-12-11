/**
 * Vidhide / Filemoon adapter (the same player runs on both brands and on the `vidhide*` mirrors).
 *
 * The page writes a player config: `sources: [{file: "…master.m3u8"}]`, or a `links` object with `hls4`/`hls3`/`mp4`
 * keys, or a packed `eval(function(p,a,c,k,e,d)…` block that builds the same array at runtime. We read the plain forms and
 * a bare manifest URL; for the packed form we rely on the request the player makes, which the browser capture keeps.
 *
 * Fixture-tested, not proven live: the page shapes come from the published extractors.
 */
import { mediaRequests } from "../media";
import type { HostAdapter, PickContext, ResolvedStream } from "../types";

const DOMAINS = [
  "vidhide.com", "vidhide.pro", "vidhidevip.com", "vidhideplus.com", "vidhidepre.com", "vidhidehub.com", "vidhidefast.com",
  "filemoon.sx", "filemoon.to", "filemoon.in", "filemoon.ws", "filemoon.nl", "moonfile.cc",
];

const absolutise = (value: string): string => (value.startsWith("//") ? `https:${value}` : value);

/** Manifest and MP4 URLs in the player config (`sources`, `links`, `file`, or a bare URL). */
export function extractVidhideSources(html: string): { hls: string[]; mp4: string[] } {
  const hls: string[] = [];
  const mp4: string[] = [];
  const push = (raw: string) => {
    const value = absolutise(raw.replace(/&amp;/g, "&").trim());
    if (!/^https?:\/\//i.test(value)) return;
    if (/\.m3u8(?:$|[?#])/i.test(value)) hls.push(value);
    else if (/\.mp4(?:$|[?#])/i.test(value)) mp4.push(value);
  };

  for (const m of html.matchAll(/\b(?:hls\d*|hls4|hls3|mp4|file|src|source|links?)\s*["']?\s*[:=]\s*["']((?:https?:)?\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/gi)) {
    push(m[1]);
  }
  // The packed player still leaves the manifest in the string table.
  for (const m of html.matchAll(/["']((?:https?:)?\/\/[^"']+\.m3u8[^"']*)["']/gi)) push(m[1]);
  const uniq = (a: string[]) => [...new Set(a)];
  return { hls: uniq(hls), mp4: uniq(mp4) };
}

export function vidhidePageUrl(url: URL): string {
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (/^[ed]\//.test(path)) return url.toString().replace(/\/d\//, "/e/");
  const id = path.split("/").pop();
  return id ? `${url.origin}/e/${id}` : url.toString();
}

export const vidhideAdapter: HostAdapter = {
  id: "vidhide",
  label: "Vidhide / Filemoon",
  domains: DOMAINS,
  matches: (url) => DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
  pageUrl: vidhidePageUrl,
  settleMs: 6000,
  clickText: ["Continue", "Play", "I am 18 or older"],
  pick(ctx: PickContext): ResolvedStream | null {
    const notes: string[] = [];
    const base = { host: "vidhide", pageUrl: ctx.pageUrl, notes };
    const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
    const fromPage = extractVidhideSources(ctx.html);

    const master = captured.find((m) => m.kind === "hls" && /master/i.test(m.url)) ?? captured.find((m) => m.kind === "hls");
    const hls = master?.url ?? fromPage.hls[0];
    if (hls) {
      notes.push(master ? "used the HLS manifest the player requested" : "read the manifest URL from the player config");
      return {
        ...base,
        kind: "hls",
        url: hls,
        masterUrl: hls,
        variants: [],
        headers: master?.headers ?? { Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, "User-Agent": ctx.userAgent, ...(ctx.cookies ? { Cookie: ctx.cookies } : {}) },
      };
    }

    const mp4Request = captured.find((m) => m.kind === "mp4");
    const mp4 = mp4Request?.url ?? fromPage.mp4[0];
    if (mp4) {
      notes.push(mp4Request ? "used the MP4 the player requested" : "read the MP4 URL from the player config");
      return {
        ...base,
        kind: "mp4",
        url: mp4,
        variants: [],
        headers: mp4Request?.headers ?? { Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, "User-Agent": ctx.userAgent, ...(ctx.cookies ? { Cookie: ctx.cookies } : {}) },
      };
    }
    notes.push("the config only has a packed/encrypted URL and the player made no media request");
    return null;
  },
};
