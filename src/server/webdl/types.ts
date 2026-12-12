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

/**
 * How the browser got past (or did not get past) the challenge page, with the seconds it took. The sidecar emits this with
 * every capture, so the admin test page and the download job can say what happened without a look at the log.
 */
export interface ChallengeInfo {
  state: "none" | "solved" | "unsolved" | "unknown";
  /** `none` = no challenge page, `itself` = it cleared on its own, `click` = it cleared after a click, `unsolved`. */
  how: "none" | "itself" | "click" | "unsolved" | "unknown";
  seconds: number;
}

/** The one-line prefix the admin shows when the browser could not take a screenshot. Never a silent blank. */
export const FRAME_ERROR_PREFIX = "frame capture failed: ";

/** The sentence for a frame that could not be taken: `frame capture failed: <reason>`. */
export function frameErrorText(reason: string | null | undefined): string {
  const text = (reason ?? "").trim() || "unknown reason";
  return `${FRAME_ERROR_PREFIX}${text}`;
}

/**
 * Where the browser screenshots go (the admin test page). A frame is a JPEG the browser took itself; `onFrameError`
 * carries the reason a shot failed, so a step can say why instead of showing an empty box.
 */
export interface FrameSink {
  onFrame?: (frame: { data: string; url: string }) => void;
  onFrameError?: (reason: string) => void;
}

/** One plain sentence for the admin: what the challenge did and how long it took. */
export function challengeSentence(info: ChallengeInfo | null | undefined): string {
  if (!info) return "no challenge result yet";
  const took = `${info.seconds.toFixed(1)} s`;
  switch (info.how) {
    case "itself":
      return `challenge cleared itself in ${took}`;
    case "click":
      return `challenge cleared after the click in ${took}`;
    case "none":
      return `no challenge page: the browser went straight through in ${took}`;
    case "unsolved":
      return `challenge: unsolved after ${took}`;
    default:
      return `${info.state === "unsolved" ? "challenge: unsolved" : "challenge"} after ${took}`;
  }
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
