import type { SourceProvider } from "./types";
import { primesrcProvider } from "./primesrc";
import { vidriftProvider } from "./vidrift";

/** Every source provider we can ask for host pages. PrimeSrc stays first (the default); VidRift is the backup. */
export const sourceProviders: SourceProvider[] = [primesrcProvider, vidriftProvider];

export const findSource = (id: string): SourceProvider | null => sourceProviders.find((p) => p.id === id) ?? null;

export const defaultSource = (): SourceProvider => primesrcProvider;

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
