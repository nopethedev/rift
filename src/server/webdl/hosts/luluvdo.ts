/**
 * Luluvdoo adapter (one host family). Luluvdoo packs its player script with the Dean Edwards packer, so the config is unpacked first.
 *
 * The page's JW Player config is read directly; the request the player makes is preferred when the config is missing.
 * Fixture-tested: the page shape comes from the published extractor, not from a live download.
 *
 * The source lists this host as `luluvdoo.com` (host_id 68) but hands out `lplaygo.com/e/<id>` links, so one adapter covers
 * both names: the owner's own sample is `https://lplaygo.com/e/o786oxjyk46z`.
 */
import { embedPage, playerAdapter } from "./family";

export const LULUVDO_DOMAINS = [
  "luluvdo.com",
  "luluvdoo.com",
  "luluvdo.to",
  "luluvdoo.to",
  "lplaygo.com",
  "lplaygo.to",
];

export const luluvdoAdapter = playerAdapter({
  id: "luluvdo",
  label: "Luluvdoo",
  domains: LULUVDO_DOMAINS,
  pageUrl: embedPage,
  packed: true,
  settleMs: 6000,
  clickText: ["Continue", "Play"],
});
