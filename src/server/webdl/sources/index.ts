import { webdlConfig } from "../config";
import type { SourceProvider } from "./types";
import { primesrcProvider } from "./primesrc";
import { vidriftProvider } from "./vidrift";

/** Every source provider we can ask for host pages. The order here is only the registry; the admin setting sets priority. */
export const sourceProviders: SourceProvider[] = [vidriftProvider, primesrcProvider];

/** The built-in source order: VidRift first (no captcha), PrimeSrc as the fallback. */
export const DEFAULT_SOURCE_PRIORITY = ["vidrift", "primesrc"] as const;

export const findSource = (id: string): SourceProvider | null => sourceProviders.find((p) => p.id === id) ?? null;

/** Known provider ids, in registry order. */
export const sourceIds = (): string[] => sourceProviders.map((p) => p.id);

/**
 * Parse a comma-separated source order. Unknown names are ignored, duplicates are dropped, and any known source the
 * owner left out is appended in the default order, so every source stays reachable as a fallback.
 */
export function parseSourcePriority(raw: string | undefined, known: string[] = sourceIds()): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (raw ?? "").split(/[,\s]+/)) {
    const id = part.trim().toLowerCase();
    if (!id || seen.has(id) || !known.includes(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of DEFAULT_SOURCE_PRIORITY) {
    if (known.includes(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of known) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** The source order in force: the admin setting, else the environment, else vidrift,primesrc. */
export function sourcePriority(raw?: string): string[] {
  return parseSourcePriority(raw ?? webdlConfig().sourcePriority);
}

/** Providers in the configured priority order. */
export function orderedSources(raw?: string): SourceProvider[] {
  return sourcePriority(raw)
    .map((id) => findSource(id))
    .filter((p): p is SourceProvider => !!p);
}

export const defaultSource = (): SourceProvider => orderedSources()[0] ?? vidriftProvider;

/**
 * Try providers in order and return the first usable answer. A provider that throws or returns an unusable answer is
 * skipped; when every provider fails, the last error is thrown. Null means every provider answered but none was usable.
 */
export async function firstWorking<T>(
  providers: SourceProvider[],
  attempt: (provider: SourceProvider) => Promise<T>,
  usable: (result: T) => boolean,
  onFail?: (provider: SourceProvider, error: unknown) => void,
): Promise<{ provider: SourceProvider; result: T } | null> {
  let lastError: unknown = null;
  for (const provider of providers) {
    try {
      const result = await attempt(provider);
      if (usable(result)) return { provider, result };
    } catch (e) {
      lastError = e;
      onFail?.(provider, e);
    }
  }
  if (lastError) throw lastError;
  return null;
}

export { primesrcProvider, vidriftProvider };
export { SOURCE_ROUTES } from "./types";
export { catalogueBaseUrl, primesrcLinkUrl, primesrcSearchUrl, titleAgrees, titleWords, titleYear } from "./primesrc";
export {
  vidriftBaseUrl,
  vidriftEmbedPath,
  vidriftEmbedUrl,
  vidriftMirrorBaseUrl,
  vidriftMirrorEmbedUrlFrom,
} from "./vidrift";
export type {
  JsonFetch,
  JsonResponse,
  SourceLink,
  SourceLookup,
  SourceProvider,
  SourceQuery,
  SourceRoute,
  SourceRouteId,
  SourceServer,
} from "./types";
