/**
 * Saved PrimeSrc responses, in the shapes the owner's design note shows.
 *
 * Movie: The Lion King (1994), IMDb tt0110357, one Voe server.
 * TV: a season 1 episode 1 of tmdb 32726, with Filemoon and Streamplay (one supported name, one not).
 *
 * They are hand-written from those examples, not captured live: the API is behind Cloudflare and this environment has no
 * network for it. The tests pin the parsing, not the live service.
 */
import type { JsonFetch, JsonResponse } from "./types";

export const MOVIE_SEARCH = JSON.stringify({
  servers: [
    {
      quality: null,
      name: "Voe",
      key: "_ot5l",
      file_size: "501.7 MB",
      file_name: "The.Lion.King.1994.BluRay.720p.x264.YIFY.mp4",
      audio_type: "orig",
      audio_language: "en",
    },
    { quality: "720p", name: "Streamtape", key: "st9x", file_size: "501.7 MB", file_name: "The.Lion.King.1994.mp4" },
  ],
});

export const MOVIE_LINK = JSON.stringify({ link: "https://voe.sx/e/t3isw0ddjm9v", host_id: 48, host: "voe.sx" });

export const TV_SEARCH = JSON.stringify({
  servers: [
    { quality: null, name: "Filemoon", key: "wKBWM", file_size: "332.1 MB", file_name: "Show.S01E01.720p.mkv" },
    { quality: null, name: "Streamplay", key: "0zCQo", file_size: "341.9 MB", file_name: "Show.S01E01.1080p.mkv" },
    { quality: "480p", name: "Voe", key: "tvVoe1", file_size: "120.4 MB", file_name: "Show.S01E01.480p.mp4" },
    { name: "no key here", quality: null },
  ],
});

export const TV_LINK = JSON.stringify({ link: "https://filemoon.sx/e/wkbmw1", host_id: 51, host: "filemoon.sx" });

/** Exactly what Cloudflare sends an uncleared client: the API returns this instead of JSON. */
export const CHALLENGE_HTML = `<!DOCTYPE html>
<html lang="en-US"><head><title>Just a moment...</title>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<meta name="robots" content="noindex,nofollow">
</head><body><div id="challenge-stage"><noscript>Enable JavaScript and cookies to continue</noscript></div>
<script>(function(){window._cf_chl_opt={cvId:"3"};})();</script>
<span data-translate="complete_sec_check">Checking your browser</span>
</body></html>`;

/** Serve saved bodies by URL; anything else fails like a dead endpoint. */
export function fakeJsonFetch(routes: Record<string, JsonResponse>): JsonFetch {
  return async (url: string) => {
    const hit = routes[url];
    if (!hit) return { status: 404, body: "not found" };
    return hit;
  };
}

export const ok = (body: string): JsonResponse => ({ status: 200, body, contentType: "application/json" });

/** The API base the fixtures' URLs use. Keeps assertions short and explicit. */
export const SOURCE_BASE = "https://primesrc.test/api/v1";
