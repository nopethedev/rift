/**
 * VidRift as a source provider (backup source, never the default).
 *
 * The player is a page built from the title ids:
 *   https://embed.vidrift.net/embed/movie/{tmdb_id}
 *   https://embed.vidrift.net/embed/tv/{tmdb_id}/{season}/{episode}
 * The embed page carries the stream config in its inline `embedMeta` JSON (a direct HLS `bigbangUrl` plus a
 * `bigbangFallback`) and the browser player also requests streams through `/api/source/...`. There is no lookup API
 * needed here: the lookup returns one virtual server row whose key is the embed URL, and the VidRift host adapter opens
 * that page in the browser and picks the media request (or the embedMeta stream) the same way the other hosts do.
 *
 * `https://embed.vidrift.in` is the documented mirror of the same player. It is only used as a fallback when
 * `embed.vidrift.net` does not answer with the player (see `hosts/vidrift.ts`); the default base stays `.net`.
 *
 * `WEB_DL_VIDRIFT_URL` and `WEB_DL_VIDRIFT_MIRROR_URL` override the bases at call time, so a mirror can be changed
 * without a rebuild.
 */
import { WebdlError } from "../types";
import type { SourceLink, SourceLookup, SourceProvider, SourceQuery, SourceServer } from "./types";

export const DEFAULT_VIDRIFT_URL = "https://embed.vidrift.net";
export const DEFAULT_VIDRIFT_MIRROR_URL = "https://embed.vidrift.in";
export const VIDRIFT_SERVER_NAME = "VidRift";
export const VIDRIFT_ROUTE_LABEL = "via the VidRift embed page";

/** Base URL from `WEB_DL_VIDRIFT_URL` (read at call time, never baked in). */
export function vidriftBaseUrl(): string {
  return (process.env.WEB_DL_VIDRIFT_URL || DEFAULT_VIDRIFT_URL).replace(/\/+$/, "");
}

/** The documented mirror of the same embed player (`WEB_DL_VIDRIFT_MIRROR_URL`, default `https://embed.vidrift.in`). */
export function vidriftMirrorBaseUrl(): string {
  return (process.env.WEB_DL_VIDRIFT_MIRROR_URL || DEFAULT_VIDRIFT_MIRROR_URL).replace(/\/+$/, "");
}

/** A positive integer TMDb id, or a plain error the admin row can show. */
function tmdbIdOf(query: SourceQuery): number {
  const id = Number(query.tmdbId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new WebdlError("VidRift needs a TMDb id (a positive number) for the movie or show.", 400, "source-no-id");
  }
  return id;
}

/** The embed path for a movie or an episode. VidRift is keyed by TMDb id, not IMDb id. */
export function vidriftEmbedPath(query: SourceQuery): string {
  const id = tmdbIdOf(query);
  if (query.type === "movie") return `/embed/movie/${id}`;
  const season = Number(query.season);
  const episode = Number(query.episode);
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 0) {
    throw new WebdlError("VidRift needs a season and an episode number for a TV show.", 400, "source-no-episode");
  }
  return `/embed/tv/${id}/${season}/${episode}`;
}

/** Build the VidRift embed URL from the TMDb id and season/episode. */
export function vidriftEmbedUrl(query: SourceQuery, base = vidriftBaseUrl()): string {
  return `${base.replace(/\/+$/, "")}${vidriftEmbedPath(query)}`;
}

/**
 * The mirror URL for a VidRift `.net` embed URL, or null when the URL is not a VidRift embed page. The host adapter
 * probes the mirror only when the `.net` embed did not answer with the player.
 */
export function vidriftMirrorEmbedUrlFrom(raw: string, mirrorBase = vidriftMirrorBaseUrl()): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!/(^|\.)vidrift\.net$/i.test(url.hostname)) return null;
  if (!url.pathname.startsWith("/embed/")) return null;
  return `${mirrorBase.replace(/\/+$/, "")}${url.pathname}${url.search}${url.hash}`;
}

/** The single source row VidRift lists for a title: its key is the embed page the host adapter opens. */
export function vidriftServer(query: SourceQuery, base = vidriftBaseUrl()): SourceServer {
  return {
    name: VIDRIFT_SERVER_NAME,
    key: vidriftEmbedUrl(query, base),
    quality: null,
    fileName: null,
    fileSize: null,
  };
}

const isVidriftHost = (hostname: string): boolean => /(^|\.)vidrift\.(?:net|in)$/i.test(hostname);

export const vidriftProvider: SourceProvider = {
  id: "vidrift",
  label: "VidRift",
  baseUrl: vidriftBaseUrl,

  async lookup(query): Promise<SourceServer[]> {
    return [vidriftServer(query)];
  },

  async lookupResult(query): Promise<SourceLookup> {
    return {
      servers: [vidriftServer(query)],
      skipped: [],
      route: { id: "api", label: VIDRIFT_ROUTE_LABEL },
    };
  },

  async link(key): Promise<SourceLink> {
    const raw = (key ?? "").trim();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new WebdlError("VidRift needs an embed URL from its lookup.", 400, "source-no-link");
    }
    if (!/^https?:$/.test(url.protocol) || !isVidriftHost(url.hostname)) {
      throw new WebdlError("VidRift needs an embed URL on vidrift.net or vidrift.in.", 400, "source-no-link");
    }
    return { link: url.toString(), host: url.hostname };
  },
};
