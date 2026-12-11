/**
 * Video-host downloader: shared types.
 *
 * The pipeline is: open the host's watch page in Camoufox (a patched Firefox), pass the JS / Cloudflare challenge like a
 * person would, record every media request the player makes, and let a per-host adapter pick the HLS master (or the direct
 * MP4) out of that traffic. The adapter only sees plain data (page HTML + recorded requests), so it is testable without a
 * browser.
 */

/** Everything worth keeping about one request the page made. */
export interface CapturedRequest {
  url: string;
  method: string;
  /** HTTP status (0 when the request never completed, e.g. the browser was closed). */
  status: number;
  /** Playwright resource type: document | xhr | fetch | media | script | ... */
  resourceType?: string;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** Response body for playlists only (m3u8/mpd), cut at `PLAYLIST_BODY_LIMIT`. */
  body?: string;
  /** ms since the page started loading. */
  at: number;
}

export interface MediaRequest {
  kind: "hls" | "mpd" | "mp4" | "segment";
  url: string;
  /** Headers needed to fetch it again (Referer, Origin, Cookie, User-Agent). */
  headers: Record<string, string>;
  /** Present for playlists. */
  body?: string;
  at: number;
}

export interface Variant {
  url: string;
  bandwidth?: number;
  /** e.g. "1920x1080" */
  resolution?: string;
  height?: number;
}

export interface ResolvedStream {
  /** Adapter id, e.g. "voe". */
  host: string;
  /** The page the browser was on. */
  pageUrl: string;
  kind: "hls" | "mp4" | "mpd";
  /** What to hand to the downloader: the best variant for HLS, else the MP4/MPD URL. */
  url: string;
  /** HLS master manifest, when one was found (preferred entry point). */
  masterUrl?: string;
  variants: Variant[];
  /** Referer / Origin / Cookie / User-Agent needed to replay the request. */
  headers: Record<string, string>;
  /** Duration in seconds when the media playlist is a VOD playlist. */
  durationSec?: number;
  live?: boolean;
  /** What the adapter did, in order, for the admin and for the logs. */
  notes: string[];
}

/** Everything an adapter gets to pick from. */
export interface PickContext {
  pageUrl: string;
  /** URL after redirects. */
  finalUrl: string;
  html: string;
  title?: string;
  requests: CapturedRequest[];
  userAgent: string;
  /** Cookie header of the browser context (all cookies, "a=b; c=d"). */
  cookies: string;
  /** Did a challenge page appear, and did the browser get past it? */
  challenge?: "none" | "solved" | "unsolved" | "unknown";
}

/** Result of the optional live-domain step: which page the browser should open. */
export interface PageStepResult {
  pageUrl: string;
  notes: string[];
}

export interface HostAdapter {
  id: string;
  label: string;
  /** Registrable domains this adapter handles. */
  domains: string[];
  matches(url: URL): boolean;
  /** Normalize a watch/embed URL to the page the player lives on. */
  pageUrl(url: URL): string;
  /**
   * Optional async step before the browser starts, for hosts whose mirrors rotate: probe the known domains with a short
   * timeout, follow redirects, and return the live one. null = no domain answered (the caller keeps the original page
   * and says so in the notes).
   */
  resolvePageUrl?(url: URL, opts: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<PageStepResult | null>;
  /** Domains the step would probe, in order, for `--dry` (no network). */
  domainChoices?(url: URL): string[];
  /** Wait a little longer after load before picking (players start lazily). */
  settleMs?: number;
  /** Buttons to click if they show up before the player starts (age gates, "continue", play). */
  clickText?: string[];
  pick(ctx: PickContext): ResolvedStream | null;
}

/** Status codes that map to HTTP responses in the admin API. */
export class WebdlError extends Error {
  constructor(message: string, public status = 500, public code?: string) {
    super(message);
    this.name = "WebdlError";
  }
}

export const isWebdlError = (e: unknown): e is WebdlError =>
  e instanceof Error && e.name === "WebdlError" && typeof (e as WebdlError).status === "number";
