import type { SourceServer } from "../sources/types";
import type { HostAdapter } from "../types";
import { voeAdapter } from "./voe";
import { streamtapeAdapter } from "./streamtape";
import { doodAdapter } from "./dood";
import { mixdropAdapter } from "./mixdrop";
import { vidhideAdapter } from "./vidhide";
import { primevidAdapter } from "./primevid";
import { luluvdoAdapter } from "./luluvdo";
import { vidmolyAdapter } from "./vidmoly";
import { vinovoAdapter } from "./vinovo";
import { vidaraAdapter } from "./vidara";
import { streamplayAdapter } from "./streamplay";
import { vidriftAdapter } from "./vidrift";
import { announceVoeDl } from "./voe-dl";

// One startup line names the vendored voe-dl commit this image carries, so a log says which copy resolved a Voe link.
// Tests are silent: the line is about the image, not about a module.
if (!process.env.VITEST) void announceVoeDl();

/** Every host we can resolve, in the order of value. Add a file here to support a new host. */
export const adapters: HostAdapter[] = [
  voeAdapter,
  streamtapeAdapter,
  doodAdapter,
  mixdropAdapter,
  vidhideAdapter,
  primevidAdapter,
  luluvdoAdapter,
  vidmolyAdapter,
  vinovoAdapter,
  vidaraAdapter,
  streamplayAdapter,
  vidriftAdapter,
];

/**
 * Test-only adapters (the local fixture host). Never part of `adapters`: the production list stays the real hosts, and
 * `adapterIds()` never lists a test host. A test registers one for the length of its run and unregisters it after.
 */
const testAdapters: HostAdapter[] = [];

export function registerTestAdapter(adapter: HostAdapter): () => void {
  if (testAdapters.some((a) => a.id === adapter.id)) throw new Error(`test adapter "${adapter.id}" is already registered`);
  testAdapters.push(adapter);
  return () => clearTestAdapter(adapter.id);
}

export function clearTestAdapter(id: string): void {
  const i = testAdapters.findIndex((a) => a.id === id);
  if (i >= 0) testAdapters.splice(i, 1);
}

export const clearTestAdapters = (): void => {
  testAdapters.length = 0;
};

/**
 * TEST ONLY: when the server runs with `WEB_DL_ALLOW_LOCAL_TEST=1`, the repo's fixture adapter is registered so a real job
 * can be proved against 127.0.0.1. The production list is untouched, and without the flag nothing changes.
 */
export async function registerFixtureForTests(): Promise<boolean> {
  if (process.env.WEB_DL_ALLOW_LOCAL_TEST !== "1") return false;
  const { fixtureAdapter } = await import("./fixture");
  if (testAdapters.some((a) => a.id === fixtureAdapter.id)) return true;
  registerTestAdapter(fixtureAdapter);
  return true;
}

/** Production adapters first, then the test-only ones. */
const allAdapters = (): HostAdapter[] => (testAdapters.length ? [...adapters, ...testAdapters] : adapters);

export function findAdapter(rawUrl: string | URL): HostAdapter | null {
  let url: URL;
  try {
    url = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
  } catch {
    return null;
  }
  return allAdapters().find((a) => a.matches(url)) ?? null;
}

export const adapterIds = () => adapters.map((a) => a.id);

/** The hosts the admin can pick from (id and label): the production list, plus a test adapter when one is registered. */
export const adapterChoices = (): { id: string; label: string; domains: string[] }[] =>
  allAdapters().map((a) => ({ id: a.id, label: a.label, domains: a.domains }));

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Source server names that do not contain the adapter id. Everything else matches by id or label. */
const SOURCE_ALIASES: Record<string, string> = {
  voe: "voe",
  streamtape: "streamtape",
  dood: "dood",
  doodstream: "dood",
  mixdrop: "mixdrop",
  vidhide: "vidhide",
  filemoon: "vidhide",
  filemooncom: "vidhide",
  // The smaller servers of the source list: the adapter id is in the name.
  primevid: "primevid",
  primevida: "primevid",
  primevidb: "primevid",
  luluvdo: "luluvdo",
  luluvdoo: "luluvdo",
  luluvdocom: "luluvdo",
  luluvdoocom: "luluvdo",
  // The same host family hands out `lplaygo.com/e/<id>` links but names itself `luluvdoo.com` (host_id 68).
  lplaygo: "luluvdo",
  lplaygocom: "luluvdo",
  vidmoly: "vidmoly",
  vinovo: "vinovo",
  vidara: "vidara",
  streamplay: "streamplay",
  vidrift: "vidrift",
};

/**
 * Which adapter handles a source's server name? "Voe" → voe, "Filemoon" → vidhide, "Streamplay" → null (no adapter).
 * An unknown name is skipped, never a reason to drop the other servers.
 */
export function adapterForSourceName(name: string): HostAdapter | null {
  const s = slug(name);
  if (!s) return null;
  const alias = SOURCE_ALIASES[s];
  if (alias) return allAdapters().find((a) => a.id === alias) ?? null;
  // A host name from the source can be a bare domain (`luluvdoo.com`): match it against the adapter's domains too.
  const byDomain = allAdapters().find((a) => a.domains.some((d) => s === slug(d)));
  if (byDomain) return byDomain;
  return allAdapters().find((a) => s.includes(slug(a.id)) || slug(a.label).includes(s)) ?? null;
}

/**
 * The one line for a page or a source host we cannot open: `no adapter for <host>`. Siblings that report a failure should
 * use this, so the owner reads the same words everywhere.
 */
export const noAdapterReason = (host: string): string => `no adapter for ${host}`;

export interface SourceServerView {
  name: string;
  key: string;
  quality: string | null;
  fileName: string | null;
  fileSize: string | null;
  /** The `/links/gos/<key>` page the item page filled in, or null for a row that never got one. */
  gosUrl: string | null;
  /** The site's own host id and the version it printed, when it printed them. */
  hostId: number | null;
  version: string | null;
  views: string | null;
  /** A token the source attaches to the link call, when it gave one. */
  token: string | null;
  /** Adapter id, or null when no adapter handles that server. */
  adapter: string | null;
  supported: boolean;
}

/** Add the adapter decision to each server row, keeping every row (supported or not). */
export function mapSourceServers(servers: SourceServer[]): SourceServerView[] {
  return servers.map((s) => {
    const adapter = adapterForSourceName(s.name);
    return {
      name: s.name,
      key: s.key,
      quality: s.quality ?? null,
      fileName: s.fileName ?? null,
      fileSize: s.fileSize ?? null,
      gosUrl: s.gosUrl?.trim() || null,
      hostId: s.hostId ?? null,
      version: s.version ?? null,
      views: s.views ?? null,
      token: s.token?.trim() || null,
      adapter: adapter?.id ?? null,
      supported: !!adapter,
    };
  });
}

export {
  voeAdapter,
  streamtapeAdapter,
  doodAdapter,
  mixdropAdapter,
  vidhideAdapter,
  primevidAdapter,
  luluvdoAdapter,
  vidmolyAdapter,
  vinovoAdapter,
  vidaraAdapter,
  streamplayAdapter,
  vidriftAdapter,
};

export { announceVoeDl, voeDlAttempt, pinnedVoeDlCommit, voeDlTag } from "./voe-dl";
