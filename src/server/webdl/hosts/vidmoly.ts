/**
 * Vidmoly adapter (one host family). Vidmoly serves a JW Player config on `/embed-<id>.html`.
 *
 * The page's JW Player config is read directly; the request the player makes is preferred when the config is missing.
 * Fixture-tested: the page shape comes from the published extractor, not from a live download.
 */
import { embedPage, playerAdapter } from "./family";

export const vidmolyAdapter = playerAdapter({
  id: "vidmoly",
  label: "Vidmoly",
  domains: ["vidmoly.to", "vidmoly.me", "vidmoly.net", "vidmoly.biz", "vidmoly.cfd"],
  pageUrl: (url) => {
    const m = /embed-([A-Za-z0-9]+)\.html/.exec(url.pathname);
    if (m) return url.toString();
    const id = url.pathname.replace(/^\/+|\/+$/g, "").split("/").pop() ?? "";
    return id ? `${url.origin}/embed-${id}.html` : url.toString();
  },
  settleMs: 6000,
  clickText: ["Continue", "Play"],
});
