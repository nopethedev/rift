/**
 * Vinovo adapter (DoodStream family). Vinovo is a DoodStream clone: `/pass_md5` handshake and a tokenised MP4.
 *
 * The tokenised MP4 the player requests wins; the `/pass_md5` handshake is kept in the notes. Fixture-tested: the page
 * shape comes from the published extractor, not from a live download.
 */
import { doodFamilyAdapter } from "./family";

export const vinovoAdapter = doodFamilyAdapter({
  id: "vinovo",
  label: "Vinovo",
  domains: ["vinovo.to", "vinovo.si", "vinovo.me", "vinovo.bz"],
  settleMs: 5000,
});
