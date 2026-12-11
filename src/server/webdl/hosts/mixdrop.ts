/**
 * Mixdrop adapter.
 *
 * The embed page writes a `MDCore` object with the file URL (`wurl` for the MP4, `vurl`/`hls` for the manifest), often with
 * a protocol-relative value. There is no handshake and no token in the URL: the CDN checks the Referer and the session
 * cookie, which the browser capture gives us. Newer players only put the URL in the request they make, so the adapter
 * takes the captured manifest or MP4 when the page has nothing.
 *
 * The page shapes here come from the published extractors, like the other adapters: fixture-tested, not proven live.
 */
import { mediaRequests } from "../media";
import type { HostAdapter, PickContext, ResolvedStream } from "../types";

const DOMAINS = ["mixdrop.co", "mixdrop.to", "mixdrop.ag", "mixdrop.bz", "mixdrop.ch", "mixdrop.club", "mixdrop.si", "mixdrop.sx", "mixdrop.vc", "mixdrop.watch", "mixdrop.ps", "m1xdrop.co"];

const absolutise = (value: string): string => (value.startsWith("//") ? `https:${value}` : value);

/** The `MDCore` fields (or any `wurl`/`vurl`/`hls` string) that point at media. */
export function extractMixdropSources(html: string): { hls: string[]; mp4: string[] } {
  const hls: string[] = [];
  const mp4: string[] = [];
  const push = (raw: string) => {
    const value = absolutise(raw.replace(/&amp;/g, "&").trim());
    if (!/^https?:\/\//i.test(value)) return;
    if (/\.m3u8(?:$|[?#])/i.test(value)) hls.push(value);
    else if (/\.mp4(?:$|[?#])/i.test(value)) mp4.push(value);
  };

  const core = /\bMDCore\s*=\s*\{([\s\S]{0,4000}?)\}\s*;/.exec(html);
  if (core) {
    for (const key of ["hls", "vurl", "wurl", "source", "file"]) {
      const m = new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']+)["']`).exec(core[1]);
      if (m) push(m[1]);
    }
  }
  // Bare fields, for the versions that set them one by one: MDCore.wurl = "//…mp4"
  for (const m of html.matchAll(/\b(?:wurl|vurl|hls|source|file)\s*[=:]\s*["']((?:https?:)?\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/gi)) {
    push(m[1]);
  }
  const uniq = (a: string[]) => [...new Set(a)];
  return { hls: uniq(hls), mp4: uniq(mp4) };
}

export function mixdropPageUrl(url: URL): string {
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (/^e\//.test(path)) return url.toString();
  const id = path.split("/").pop();
  return id ? `${url.origin}/e/${id}` : url.toString();
}

export const mixdropAdapter: HostAdapter = {
  id: "mixdrop",
  label: "Mixdrop",
  domains: DOMAINS,
  matches: (url) => DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
  pageUrl: mixdropPageUrl,
  settleMs: 5000,
  clickText: ["Continue", "Play"],
  pick(ctx: PickContext): ResolvedStream | null {
    const notes: string[] = [];
    const base = { host: "mixdrop", pageUrl: ctx.pageUrl, notes };
    const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
    const fromPage = extractMixdropSources(ctx.html);

    const master = captured.find((m) => m.kind === "hls" && /master/i.test(m.url)) ?? captured.find((m) => m.kind === "hls");
    const hls = master?.url ?? fromPage.hls[0];
    if (hls) {
      notes.push(master ? "used the HLS manifest the player requested" : "read the manifest URL from the MDCore block");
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
      notes.push(mp4Request ? "used the MP4 the player requested" : "read the MP4 URL from the MDCore block");
      return {
        ...base,
        kind: "mp4",
        url: mp4,
        variants: [],
        headers: mp4Request?.headers ?? { Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, "User-Agent": ctx.userAgent, ...(ctx.cookies ? { Cookie: ctx.cookies } : {}) },
      };
    }
    notes.push("no MDCore URL and no media request: the player probably needed a click or the link is dead");
    return null;
  },
};
