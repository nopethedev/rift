/**
 * Adapters for the smaller hosts, built from the same two player shapes:
 *
 *  - `playerAdapter`: a JW Player config (`sources:[{file}]`, `file: "…"`), optionally inside a Dean Edwards packed
 *    `eval(function(p,a,c,k,e,d)…)` block. PrimeVid, Vidmoly and Luluvdo use this shape.
 *  - `doodFamilyAdapter`: the DoodStream `/pass_md5/<hash>/<token>` handshake, with the tokenised MP4 the player asks for.
 *    Vinovo, Vidara and Streamplay are DoodStream clones, so they get the same pick.
 *
 * Both prefer the request the real player made (it already has the token, the Referer check and the session), and fall
 * back to the page markup. Fixture-tested: the page shapes come from the published extractors, not from a live download.
 */
import { mediaRequests } from "../media";
import type { HostAdapter, PickContext, ResolvedStream } from "../types";
import { challengeOn, jwSources, passMd5, replayHeaders, unpackPacked } from "./players";

export interface PlayerSpec {
  id: string;
  label: string;
  domains: string[];
  /** Watch URL → the page the player lives on. */
  pageUrl: (url: URL) => string;
  /** Unpack `eval(function(p,a,c,k,e,d)…)` blocks before reading the config. */
  packed?: boolean;
  settleMs?: number;
  clickText?: string[];
}

const lastSegment = (path: string): string => path.replace(/^\/+|\/+$/g, "").split("/").pop() ?? "";

/** `/e/<id>` page, the shape PrimeVid and the DoodStream family use. */
export const embedPage = (url: URL): string => {
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (/^e\//.test(path)) return url.toString();
  const id = lastSegment(path);
  return id ? `${url.origin}/e/${id}` : url.toString();
};

export function playerAdapter(spec: PlayerSpec): HostAdapter {
  const matches = (url: URL) => spec.domains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`));
  return {
    id: spec.id,
    label: spec.label,
    domains: spec.domains,
    matches,
    pageUrl: spec.pageUrl,
    settleMs: spec.settleMs ?? 6000,
    clickText: spec.clickText ?? ["Continue", "Play"],
    pick(ctx: PickContext): ResolvedStream | null {
      const notes: string[] = [];
      const base = { host: spec.id, pageUrl: ctx.pageUrl, notes };
      const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
      const page = spec.packed ? unpackPacked(ctx.html) : ctx.html;
      const fromPage = jwSources(page);
      const challenge = challengeOn(ctx.html);
      if (challenge) notes.push(`${spec.label}: the page showed a ${challenge} challenge`);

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
          headers: master?.headers ?? replayHeaders(ctx),
        };
      }
      const mp4Request = captured.find((m) => m.kind === "mp4");
      const mp4 = mp4Request?.url ?? fromPage.mp4[0];
      if (mp4) {
        notes.push(mp4Request ? "used the MP4 the player requested" : "read the MP4 URL from the player config");
        return { ...base, kind: "mp4", url: mp4, variants: [], headers: mp4Request?.headers ?? replayHeaders(ctx) };
      }
      notes.push(
        challenge
          ? `${spec.label} only served a ${challenge} challenge page; no player config and no media request`
          : `${spec.label} page had no player config and the player made no media request`,
      );
      return null;
    },
  };
}

export interface DoodFamilySpec {
  id: string;
  label: string;
  domains: string[];
  settleMs?: number;
  clickText?: string[];
}

export function doodFamilyAdapter(spec: DoodFamilySpec): HostAdapter {
  const matches = (url: URL) => spec.domains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`));
  return {
    id: spec.id,
    label: spec.label,
    domains: spec.domains,
    matches,
    pageUrl: embedPage,
    settleMs: spec.settleMs ?? 5000,
    clickText: spec.clickText ?? ["Continue", "Play"],
    pick(ctx: PickContext): ResolvedStream | null {
      const notes: string[] = [];
      const base = { host: spec.id, pageUrl: ctx.pageUrl, notes };
      const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
      const fromPage = jwSources(unpackPacked(ctx.html));
      const pass = passMd5(ctx.html, ctx.pageUrl);
      const challenge = challengeOn(ctx.html);
      if (pass) notes.push(`found the pass_md5 handshake (${pass.url.replace(/^https?:\/\/[^/]+/, "")})`);
      if (challenge) notes.push(`${spec.label}: the page showed a ${challenge} challenge`);

      const mp4 = captured.find((m) => m.kind === "mp4" && /[?&](token|expiry)=/i.test(m.url)) ?? captured.find((m) => m.kind === "mp4");
      const url = mp4?.url ?? fromPage.hls[0] ?? fromPage.mp4[0];
      if (url) {
        const kind = /\.m3u8(?:$|[?#])/i.test(url) ? "hls" : "mp4";
        notes.push(mp4 ? "used the player's media request; the CDN checks the Referer" : "read the media URL from the page config");
        return {
          ...base,
          kind,
          url,
          ...(kind === "hls" ? { masterUrl: url } : {}),
          variants: [],
          headers: mp4?.headers ?? replayHeaders(ctx),
        };
      }
      notes.push(
        pass
          ? `${spec.label}: the player never requested the file, only the pass_md5 handshake is known`
          : challenge
            ? `${spec.label} only served a ${challenge} challenge page; no pass_md5 and no media request`
            : `${spec.label} page had no pass_md5 and the player made no media request`,
      );
      return null;
    },
  };
}
