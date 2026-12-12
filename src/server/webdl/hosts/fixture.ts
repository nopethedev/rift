/**
 * Fixture host adapter — TEST ONLY.
 *
 * It handles the in-repo fixture site (`scripts/fixtures/host-server.mjs`), which runs on 127.0.0.1 so the whole
 * downloader chain can be proven with a real browser on a machine where the real hosts are blocked.
 *
 * This adapter is never part of the production list: `adapters` and `adapterIds()` in `./index` do not include it, and a
 * test must call `registerTestAdapter(fixtureAdapter)` before `findAdapter` can see it. It also only matches a local
 * host, so a real URL can never reach it.
 */
import type { HostAdapter, PickContext, ResolvedStream } from "../types";

export const FIXTURE_ID = "fixture";
export const FIXTURE_NOTE = "test fixture host (local server, not a real site)";

const LOCAL = new Set(["127.0.0.1", "localhost"]);

function isFixtureUrl(url: URL): boolean {
  return LOCAL.has(url.hostname) && (url.pathname.startsWith("/v/") || url.pathname.startsWith("/blocked/"));
}

/** The `/file/…` URL the page asked for, from a media/xhr request or from the HTML (`<video src>`). */
export function fixtureFileUrl(ctx: Pick<PickContext, "requests" | "html" | "finalUrl" | "pageUrl">): string | null {
  for (const r of ctx.requests) {
    try {
      const u = new URL(r.url, ctx.finalUrl || ctx.pageUrl);
      if (u.pathname.startsWith("/file/")) return u.toString();
    } catch {
      /* not a URL */
    }
  }
  const m = /<video[^>]*\ssrc\s*=\s*["']([^"']*\/file\/[^"']*)["']/i.exec(ctx.html);
  if (m) {
    try {
      return new URL(m[1], ctx.finalUrl || ctx.pageUrl).toString();
    } catch {
      return null;
    }
  }
  return null;
}

export const fixtureAdapter: HostAdapter = {
  id: FIXTURE_ID,
  label: "Fixture (test only)",
  domains: ["127.0.0.1", "localhost"],
  matches: (url) => isFixtureUrl(url),
  pageUrl: (url) => url.toString(),
  /** The fixture page clears itself after about 900 ms: a short wait is enough for the player to ask for the file. */
  settleMs: 1200,
  pick(ctx: PickContext): ResolvedStream | null {
    const url = fixtureFileUrl(ctx);
    if (!url) return null;
    return {
      host: FIXTURE_ID,
      pageUrl: ctx.pageUrl,
      kind: "mp4",
      url,
      variants: [],
      headers: { Referer: ctx.pageUrl, "User-Agent": ctx.userAgent },
      notes: [FIXTURE_NOTE, "the page cleared itself, then its player asked for /file/…"],
    };
  },
};
