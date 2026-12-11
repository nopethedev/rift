/**
 * Luluvdoo adapter (one host family). Luluvdoo packs its player script with the Dean Edwards packer, so the config is unpacked first.
 *
 * The page's JW Player config is read directly; the request the player makes is preferred when the config is missing.
 * Fixture-tested: the page shape comes from the published extractor, not from a live download.
 */
import { embedPage, playerAdapter } from "./family";

export const luluvdoAdapter = playerAdapter({
  id: "luluvdo",
  label: "Luluvdoo",
  domains: ["luluvdo.com", "luluvdoo.com", "luluvdo.to", "luluvdoo.to"],
  pageUrl: embedPage,
  packed: true,
  settleMs: 6000,
  clickText: ["Continue", "Play"],
});
