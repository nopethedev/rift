import type { HostAdapter } from "../types";
import { voeAdapter } from "./voe";
import { streamtapeAdapter } from "./streamtape";
import { doodAdapter } from "./dood";
import { mixdropAdapter } from "./mixdrop";
import { vidhideAdapter } from "./vidhide";

/** Every host we can resolve, in the order of value. Add a file here to support a new host. */
export const adapters: HostAdapter[] = [voeAdapter, streamtapeAdapter, doodAdapter, mixdropAdapter, vidhideAdapter];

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

export { voeAdapter, streamtapeAdapter, doodAdapter, mixdropAdapter, vidhideAdapter };
