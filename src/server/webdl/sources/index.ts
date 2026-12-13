import type { SourceProvider } from "./types";
import { primesrcProvider } from "./primesrc";

/** Every source provider we can ask for host pages. Add a file here to support another source. */
export const sourceProviders: SourceProvider[] = [primesrcProvider];

export const findSource = (id: string): SourceProvider | null => sourceProviders.find((p) => p.id === id) ?? null;

export const defaultSource = (): SourceProvider => primesrcProvider;

export { primesrcProvider };
export { SOURCE_ROUTES } from "./types";
export { catalogueBaseUrl, primesrcLinkUrl, primesrcSearchUrl, titleAgrees, titleWords, titleYear } from "./primesrc";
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
