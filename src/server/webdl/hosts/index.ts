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
];

export function findAdapter(rawUrl: string | URL): HostAdapter | null {
  let url: URL;
  try {
    url = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
  } catch {
    return null;
  }
  return adapters.find((a) => a.matches(url)) ?? null;
}

export const adapterIds = () => adapters.map((a) => a.id);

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
  vidmoly: "vidmoly",
  vinovo: "vinovo",
  vidara: "vidara",
  streamplay: "streamplay",
};

/**
 * Which adapter handles a source's server name? "Voe" → voe, "Filemoon" → vidhide, "Streamplay" → null (no adapter).
 * An unknown name is skipped, never a reason to drop the other servers.
 */
export function adapterForSourceName(name: string): HostAdapter | null {
  const s = slug(name);
  if (!s) return null;
  const alias = SOURCE_ALIASES[s];
  if (alias) return adapters.find((a) => a.id === alias) ?? null;
  return adapters.find((a) => s.includes(slug(a.id)) || slug(a.label).includes(s)) ?? null;
}

export interface SourceServerView {
  name: string;
  key: string;
  quality: string | null;
  fileName: string | null;
  fileSize: string | null;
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
};
