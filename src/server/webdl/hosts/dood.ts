/**
 * DoodStream adapter (dood.to / dood.watch / d000d and the rotating mirrors).
 *
 * The embed page embeds a `/pass_md5/<hash>/<token>` path. Fetching that path with the embed URL as Referer returns the
 * CDN prefix; the player appends 10 random characters plus `?token=<token>&expiry=<ms>` to get the MP4. The CDN checks the
 * Referer, so the replay headers matter more than the URL itself.
 *
 * We prefer the MP4 the browser really requested (that URL already carries a valid token and expiry); the pass_md5 parse is
 * kept for the notes and for the case where the player is still deciding.
 */
import { candidateOrigins, probeDomains } from "../domains";
import { mediaRequests } from "../media";
import type { HostAdapter, PickContext, ResolvedStream } from "../types";

/**
 * Order matters: the common ones first, then the rotating mirrors. DoodStream retires a domain by answering 301 to a
 * parking page and then 403, so the domain step below finds a live one instead of failing on the pasted host.
 */
const DOMAINS = [
  "dood.to", "dood.wf", "dood.watch", "dood.so", "doods.pro", "d0000d.com", "d000d.com", "ds2play.com",
  "dood.ws", "dood.la", "dood.li", "dood.yt", "dood.re", "dood.pm", "dood.sh", "dooood.com", "doodstream.com",
  "doodstream.to", "playmogo.com",
  // The 200/301 answers from a live run: doodstream.com and ds2play.com redirect to the my3cloud player.
  "my3cloud.com", "my3cloud.net",
];

/** The file code from `/e/<code>`, `/d/<code>` or a bare `/<code>` path. */
export function doodCode(url: URL): string | null {
  const m = /^\/(?:[ed]\/)?([A-Za-z0-9]{4,})\/?$/.exec(url.pathname);
  return m ? m[1] : null;
}

export interface DoodPass {
  /** Absolute `/pass_md5/...` URL on the page's origin. */
  url: string;
  /** Last path segment; also the token the final URL needs. */
  token: string;
}

/** The pass_md5 handshake path, if the page has one. */
export function extractDoodPass(html: string, pageUrl: string): DoodPass | null {
  const m = /\/pass_md5\/[^\s'"<>\\]+/.exec(html);
  if (!m) return null;
  const raw = m[0].replace(/&amp;/g, "&");
  const url = raw.startsWith("http") ? raw : new URL(raw, pageUrl).toString();
  const token = raw.split("?")[0].split("/").filter(Boolean).pop() ?? "";
  return { url, token };
}

/** Build the final CDN URL from the pass_md5 response body (a prefix ending in "/"). */
export function buildDoodUrl(prefix: string, token: string, suffix: string, expiryMs: number): string {
  const base = prefix.trim().replace(/\/?$/, "/");
  return `${base}${suffix}?token=${encodeURIComponent(token)}&expiry=${expiryMs}`;
}

export function doodPageUrl(url: URL): string {
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (/^e\//.test(path)) return url.toString();
  const id = path.split("/").pop();
  return id ? `${url.origin}/e/${id}` : url.toString();
}

export const doodAdapter: HostAdapter = {
  id: "dood",
  label: "DoodStream",
  domains: DOMAINS,
  matches: (url) => DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
  pageUrl: doodPageUrl,
  settleMs: 5000,
  clickText: ["Continue", "Play"],
  domainChoices: (url) => candidateOrigins("dood", url, DOMAINS).map((o) => new URL(o).hostname),
  async resolvePageUrl(url, opts = {}) {
    const code = doodCode(url);
    const notes: string[] = [];
    if (!code) {
      notes.push("the URL has no DoodStream file code; opened it as given");
      return { pageUrl: url.toString(), notes };
    }
    const origins = candidateOrigins("dood", url, DOMAINS);
    const hit = await probeDomains("dood", origins, (origin) => `/e/${code}`, {
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      notes,
    });
    if (!hit) {
      // Keep the page the operator pasted (the browser may still get through) but say plainly that no mirror answered.
      notes.push(`no DoodStream mirror answered for code ${code}; tried ${origins.length} domain(s)`);
      return { pageUrl: `${url.origin}/e/${code}`, notes };
    }
    return { pageUrl: hit.pageUrl, notes };
  },
  pick(ctx: PickContext): ResolvedStream | null {
    const notes: string[] = [];
    const base = { host: "dood", pageUrl: ctx.pageUrl, notes };
    const pass = extractDoodPass(ctx.html, ctx.pageUrl);
    if (pass) notes.push(`found the pass_md5 handshake (${pass.url.replace(/^https?:\/\/[^/]+/, "")})`);

    const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
    const mp4 = captured.find((m) => m.kind === "mp4" && /[?&](token|expiry)=/i.test(m.url)) ?? captured.find((m) => m.kind === "mp4");
    if (mp4) {
      notes.push("used the tokenised MP4 the player requested; the CDN checks the Referer");
      return { ...base, kind: "mp4", url: mp4.url, variants: [], headers: mp4.headers };
    }
    if (pass) notes.push("the player never requested the MP4: only the handshake is known");
    return null;
  },
};
