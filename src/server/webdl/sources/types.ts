/**
 * Source provider interface: "give me the host pages for this title id".
 *
 * The host adapters (Voe, Streamtape, ...) know how to get a stream out of one page. A source provider knows where those
 * pages are listed for a movie or an episode, so the operator does not have to find a URL by hand. PrimeSrc is the first
 * one; another source only has to implement this interface.
 *
 * Every provider returns plain data and takes an injectable fetch, so tests run offline.
 */
import { WebdlError } from "../types";
import type { ChallengeInfo } from "../types";
import type { HandoffEvent } from "../engine";
import { maskSourceUrl } from "../mask";

/**
 * The hand-off the source API shares with the host pages: pause a stalled challenge for the owner's click. A provider
 * passes these straight to its capture; a test or a CLI that cannot be clicked leaves them out and the budget bounds it.
 */
export interface ChallengeHandoff {
  /** Pause a stalled source challenge and wait this long for the owner's click (0 = off). */
  handoffMs?: number;
  /** The hand-off changed phase: waiting (with the frame), clicked, cleared, rejected or timeout. */
  onHandoff?: (event: HandoffEvent) => void;
  /** The page was classified (`waiting for cloudflare to clear itself (no checkbox on the page)`). */
  onChallenge?: (info: { kind: ChallengeInfo["kind"]; note: string }) => void;
}

export interface SourceQuery {
  type: "movie" | "tv";
  /** `tt0110357` style. Either this or `tmdbId` is required. */
  imdbId?: string;
  tmdbId?: number;
  season?: number;
  episode?: number;
}

export interface SourceServer {
  /** Display name the source uses, e.g. "Voe", "Filemoon", "Streamplay". */
  name: string;
  /** Opaque key for the link step. */
  key: string;
  quality?: string | null;
  fileName?: string | null;
  fileSize?: string | null;
  /**
   * The `/links/gos/<key>` page the item page itself filled in for this row. Followed in the browser, that page solves its
   * own Turnstile and goes on to the host: no JSON call is needed. Empty when the row never got one.
   */
  gosUrl?: string | null;
  /** The site's own host id (`host_id="81"`), when the page printed one. */
  hostId?: number | null;
  /** The version number the page printed (`link_version="0"`). */
  version?: string | null;
  /** Views the page printed for this row, e.g. `261 views`. */
  views?: string | null;
  /** A token the source attaches to the link call, sent as `&token=` exactly as the site does. */
  token?: string | null;
}

/**
 * How the source list was really obtained, in the words a row shows. `api` is the normal route (the site's own JSON API by
 * id); `page` is the item page's own source table, used when `WEB_DL_SOURCE_ROUTE=page`; `page-fallback` is that same page
 * used because the api call could not be cleared and `WEB_DL_SOURCE_PAGE_FALLBACK=1`.
 */
export type SourceRouteId = "api" | "page" | "page-fallback";

export interface SourceRoute {
  id: SourceRouteId;
  /** `via the primesrc api` or `via the page's source table`. */
  label: string;
}

export const SOURCE_ROUTES: Record<SourceRouteId, SourceRoute> = {
  api: { id: "api", label: "via the primesrc api" },
  page: { id: "page", label: "via the page's source table" },
  "page-fallback": { id: "page-fallback", label: "via the page's source table (fallback)" },
};

/** A source lookup with the route it took, the page it read and the match it chose. */
export interface SourceLookup {
  servers: SourceServer[];
  /**
   * Servers the source listed that no adapter can open. The api route drops them from `servers` and names them here, so a
   * run never spends a browser on a host it cannot resolve, and the row still reports what was skipped.
   */
  skipped?: { name: string; key: string }[];
  route: SourceRoute;
  /** The item page that was rendered (page route only). */
  pageUrl?: string;
  /** The item page's own title, as the site printed it. */
  pageTitle?: string;
  /** The result the site's own search matched, as it printed it. */
  chosenTitle?: string;
}

/** What a row says when a lookup carries no route: plain words, never an uncaught TypeError. */
export const NO_ROUTE_LABEL = "no route recorded for this lookup";

/** The servers of a lookup: [] when it carries none. A wrong-shaped answer never throws here. */
export function lookupServers(found: unknown): SourceServer[] {
  if (Array.isArray(found)) return found as SourceServer[];
  const servers = (found as { servers?: unknown } | null | undefined)?.servers;
  return Array.isArray(servers) ? (servers as SourceServer[]) : [];
}

/** The route label of a lookup, or a plain sentence when the lookup carries no route. */
export function lookupRouteLabel(found: unknown): string {
  const route = (found as { route?: { label?: unknown } } | null | undefined)?.route;
  const label = route?.label;
  return typeof label === "string" && label.trim() ? label.trim() : NO_ROUTE_LABEL;
}

/** The answer of a source API call made from inside the browser page. */
export interface PageJson {
  status: number;
  body: string;
  /** Browser session cookies and UA, so the next request can reuse the clearance. */
  cookies?: string;
  userAgent?: string;
  challengeClicked?: boolean;
  strategy?: string;
  /** The saved `cf_clearance` pair was used for this call. */
  clearance?: boolean;
  /** The owner's saved click really ran in this call (the row says so). */
  calibrationUsed?: boolean;
  /** The saved click ran and the challenge page then cleared (false = it was still up). */
  calibrationCleared?: boolean;
  /** How the browser got past (or did not get past) the challenge page. */
  challenge?: ChallengeInfo;
  /** The source solver's own result (`cfsolve: clearance ok`, `cfsolve: failed (...)`), in the row and log. */
  solver?: string;
  /** Was the NopeCHA addon in the browser, and did it take the key? The row says so in plain words. */
  nopecha?: { loaded: boolean; keySet?: string; detail?: string; skipped?: boolean };
}

/** One JSON call through the browser page (the link endpoint is behind Cloudflare). */
export type PageJsonFetch = (url: string) => Promise<PageJson>;

export interface SourceLink {
  /** The host page, e.g. `https://voe.sx/e/t3isw0ddjm9v`. */
  link: string;
  // The API names the host separately (`host: "luluvdoo.com"`); the adapter is picked by the link's own domain.
  /** Host the source reports, e.g. `voe.sx`. */
  host?: string | null;
  hostId?: number | null;
  /** Cookies and UA of the browser page that answered (the host checks them on the media request). */
  cookies?: string;
  userAgent?: string;
  /** The saved `cf_clearance` pair was used for this call. */
  clearance?: boolean;
  /** The owner's saved click really ran for this call. */
  calibrationUsed?: boolean;
  /** How the browser got past (or did not get past) the challenge page. */
  challenge?: ChallengeInfo;
  /** The source solver's own result (`cfsolve: clearance ok`, `cfsolve: failed (...)`), in the row and log. */
  solver?: string;
  /** Was the NopeCHA addon in the browser? A missing addon is said in the row, never silent. */
  nopecha?: { loaded: boolean; keySet?: string; detail?: string; skipped?: boolean };
}

export interface JsonResponse {
  status: number;
  body: string;
  contentType?: string;
}

/** One GET, body as text. The default is the Camoufox session; tests inject a map. */
export type JsonFetch = (url: string) => Promise<JsonResponse>;

export interface SourceProvider {
  id: string;
  label: string;
  /** Base URL from `WEB_DL_SOURCE_URL` (read at call time, never baked in). */
  baseUrl(): string;
  lookup(
    query: SourceQuery,
    opts?: {
      fetchJson?: JsonFetch;
      store?: import("../cache").CacheStore;
      frames?: import("../types").FrameSink;
      /** The row's live session: a stalled source call can pause and take the owner's click. */
      session?: (opts: import("../engine").CaptureOptions) => import("../engine").CaptureSession;
    } & ChallengeHandoff,
  ): Promise<SourceServer[]>;
  /**
   * The lookup the admin path uses: the api by id, or the rendered item page when the page route is asked for, with the
   * route that really ran. Optional so a provider can be written against `lookup` alone.
   */
  lookupResult?(
    query: SourceQuery,
    opts?: {
      fetchJson?: JsonFetch;
      store?: import("../cache").CacheStore;
      frames?: import("../types").FrameSink;
      session?: (opts: import("../engine").CaptureOptions) => import("../engine").CaptureSession;
      /** The film's own title and year, for the site's search and the title check. Default: TMDb. */
      titleFor?: (query: SourceQuery) => Promise<{ name: string; year?: number } | null>;
      /** Read the rendered catalogue page; tests inject a saved capture. */
      catalogue?: (spec: import("../engine").CaptureOptions["catalogue"]) => Promise<import("../engine").CatalogueRead>;
    } & ChallengeHandoff,
  ): Promise<SourceLookup>;
  link(
    key: string,
    opts?: {
      fetchJson?: JsonFetch;
      page?: PageJsonFetch;
      frames?: import("../types").FrameSink;
      /** The row's live session: a stalled source call can pause and take the owner's click. */
      session?: (opts: import("../engine").CaptureOptions) => import("../engine").CaptureSession;
      /** The `/links/gos/<key>` page the item page filled in: follow it through its own Turnstile to the host. */
      gosUrl?: string | null;
      /** A token the source attaches to the link call (`&token=`), as the site itself does. */
      token?: string | null;
      /** Follow a `/links/gos/<key>` page; tests inject a saved follow. */
      followPage?: (url: string) => Promise<import("../engine").FollowResult>;
      /** Title ids so the embed page can be built from them; when this and `serverName` are set, embed is tried first. */
      query?: SourceQuery;
      /** The server's display name, sent as the embed page's `serverOrder`. */
      serverName?: string | null;
      /** Embed capture override for tests; the default opens the embed page in Camoufox. */
      embedPage?: (url: string) => Promise<import("../engine").EmbedResult | null>;
    } & ChallengeHandoff,
  ): Promise<SourceLink>;
}

/**
 * Is this a Cloudflare / DDoS-Guard challenge page instead of the JSON we asked for?
 * The source sits behind Cloudflare, so an uncleared session gets `403`, `cf-mitigated: challenge` and a
 * `<title>Just a moment...</title>` page. It must never reach `JSON.parse`.
 */
export function isChallengeBody(body: string, status = 0): boolean {
  const head = body.slice(0, 8000);
  if (!head.trim()) return false;
  if (/cf-mitigated\s*:\s*challenge/i.test(head)) return true;
  if (/<title>\s*(?:just a moment|attention required|ddos-guard|access denied)/i.test(head)) return true;
  if (status === 403 && /<html|<!doctype html/i.test(head)) return true;
  // Any HTML where JSON was expected is a challenge or a login wall, not data.
  return /^\s*(?:<!--[\s\S]{0,200}?-->\s*)?<!?[a-z]/i.test(head) && /<\/?html/i.test(head);
}

/**
 * The first characters of a body, on one line: enough for a person to see what the source really answered. Used in every
 * "this was not JSON" reason, so the owner never has to open a terminal to find out.
 */
export function bodySnippet(body: string, max = 200): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * A request that got no HTTP answer at all: status 0, no content type, and the browser's own error text as the body
 * (Firefox: `TypeError: Network error when attempting to fetch resource.`). Returns that cause; null for a real HTTP reply.
 */
export function fetchFailureCause(res: { status: number; contentType?: string; body: string }): string | null {
  if (res.status !== 0) return null;
  if ((res.contentType ?? "").trim()) return null;
  const cause = (res.body ?? "").replace(/\s+/g, " ").trim();
  return cause || "the browser gave no reason";
}

/** Plain words for a browser request that failed before any HTTP answer: which URL, the cause, and what to check. */
export function fetchFailureText(url: string, cause: string): string {
  const at = url ? maskSourceUrl(url) : "the source endpoint";
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    host = "";
  }
  return (
    `could not reach the source endpoint ${at} — the request failed before any HTTP answer (${cause})` +
    ` · check the container's connection${host ? ` to ${host}` : ""} and DNS, then try again`
  );
}

/**
 * The one sentence a failed source call gives. It always names what came back, in this order: the cause, the endpoint
 * URL (key masked), the HTTP status, the content type and the first 200 characters of the body. A challenge page says so
 * in the owner's words and is never called a JSON error. A request that got no HTTP answer says which URL failed and
 * the browser's own cause in plain words, never "HTTP 0, no content type". The row appends the Calibrations line.
 */
export function sourceFailureText(input: {
  /**
   * `challenge` when the body is a challenge page, `not-json` when the endpoint answered something else, and
   * `cleared-empty` when the challenge really passed and the page then carried nothing. The last one is never a solver
   * failure, so it never says "unsolved".
   */
  kind: "challenge" | "not-json" | "cleared-empty";
  url?: string;
  status: number;
  contentType?: string;
  body: string;
  /** Which page it was, in plain words: `waiting for cloudflare to clear itself (no checkbox on the page)`. */
  cause?: string;
  /** What the owner can do about it; a hint, never a claim about a cause we did not see. */
  hint?: string;
}): string {
  const at = input.url ? maskSourceUrl(input.url) : "the source endpoint";
  const hint = input.hint?.trim() ? ` · ${input.hint.trim()}` : "";
  // No HTTP answer at all (status 0, no content type): name the URL and the cause, never "HTTP 0, no content type".
  const network = fetchFailureCause(input);
  if (network) return `${fetchFailureText(input.url ?? "", network)}${hint}`;
  const type = input.contentType?.split(";")[0]?.trim() || "no content type";
  const snippet = bodySnippet(input.body) || "(empty body)";
  const why = input.cause?.trim() || "click to clear";
  const head =
    input.kind === "challenge"
      ? `cloudflare challenge on the source endpoint — ${why}`
      : input.kind === "cleared-empty"
        ? "cleared, page empty — the challenge passed and the endpoint gave no answer"
        : "the source endpoint did not answer JSON";
  return `${head} · ${at} · HTTP ${input.status} · ${type} · ${snippet}${hint}`;
}

/**
 * Parse a provider response, with one clear error for a challenge and one for anything else. The content type is not
 * checked: the body decides. Every failure names the endpoint (key masked), the status, the content type and the first
 * 200 characters, because the source can answer HTML, plain text or a partial error page and the owner needs to see which.
 */
export function parseProviderJson<T>(res: JsonResponse, what: string, url?: string): T {
  if (isChallengeBody(res.body, res.status)) {
    throw new WebdlError(
      `${what}: ${sourceFailureText({ kind: "challenge", url, status: res.status, contentType: res.contentType, body: res.body })}`,
      502,
      "source-challenge",
    );
  }
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new WebdlError(
      `${what}: ${sourceFailureText({ kind: "not-json", url, status: res.status, contentType: res.contentType, body: res.body })}`,
      502,
      "source-bad-json",
    );
  }
}
