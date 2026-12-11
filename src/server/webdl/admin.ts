/** Small glue between the host-download module and the admin API: adapter list, engine status, error mapping. */
import { HttpError } from "@/server/api";
import { adapters } from "./hosts";
import { engineStatus } from "./engine";
import { isWebdlError } from "./types";

export function getAdapterViews() {
  return adapters.map((a) => ({ id: a.id, label: a.label, domains: a.domains }));
}

export async function engineAvailable(): Promise<{ available: boolean; detail: string }> {
  return engineStatus();
}

export function mapWebdlError(e: unknown): never {
  if (isWebdlError(e)) throw new HttpError(e.status, e.message, e.code ? { code: e.code } : undefined);
  throw e;
}
