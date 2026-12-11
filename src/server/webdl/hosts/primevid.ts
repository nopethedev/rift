/**
 * PrimeVid adapter (one host family). PrimeVid runs a JW Player config on an `/e/<id>` page.
 *
 * The page's JW Player config is read directly; the request the player makes is preferred when the config is missing.
 * Fixture-tested: the page shape comes from the published extractor, not from a live download.
 */
import { embedPage, playerAdapter } from "./family";

export const primevidAdapter = playerAdapter({
  id: "primevid",
  label: "PrimeVid",
  domains: ["primevid.to", "primevid.net", "primevid.cc", "primevid.pro", "primevid.stream"],
  pageUrl: embedPage,
  settleMs: 6000,
  clickText: ["Continue", "Play"],
});
