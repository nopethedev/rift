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
  /** The response content type without its charset (`video/mp4`, `application/vnd.apple.mpegurl`). */
  contentType?: string;
  /** Real response size when the host declared one (`content-length`), else the playlist body length. */
  bytes?: number;
  /** The URL this request was redirected from, when it was. */
  redirectedFrom?: string;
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
 * Which Cloudflare page this is. A managed challenge shows a tick box a person can click; an interstitial shows only a
 * spinner and clears itself. They need different waits, and a row must say which one the browser met.
 */
export type ChallengeKind = "self" | "widget" | "image" | "unknown";

/**
 * How the browser got past (or did not get past) the challenge page, with the seconds it took. The sidecar emits this with
 * every capture, so the admin test page and the download job can say what happened without a look at the log.
 */
export interface ChallengeInfo {
  state: "none" | "solved" | "unsolved" | "unknown";
  /** `none` = no challenge page, `itself` = it cleared on its own, `click` = it cleared after a click, `cfsolve` = the Rust solver cleared it, `unsolved`. */
  how: "none" | "itself" | "click" | "cfsolve" | "unsolved" | "unknown";
  seconds: number;
  /** What the page showed: a clickable tick box, a self-resolving interstitial, or an image puzzle. */
  kind?: ChallengeKind;
  /** The same in plain words, as the sidecar logged it: `waiting for cloudflare to clear itself (no checkbox on the page)`. */
  note?: string;
  /** How many clicks the browser's humanizer placed on the tick box, and in how many rounds. */
  clicks?: number;
  rounds?: number;
  /** How many pointer moves the humanizer really dispatched: the proof that the impatient hand was not a no-op. */
  moves?: number;
  /** The spinner's last reading: `moving` (still loading), `stopped` (nothing moved) or `unknown` (not read). Text only. */
  motion?: string;
  /**
   * The sidecar's sentence about its clicks: how many went down, on what interval, and how the attempt ended, e.g.
   * `4 clicks on a 5 s interval, each after a curved move onto the box · challenge cleared after 21.0 s`.
   */
  summary?: string;
  /**
   * The last click attempt, as the sidecar photographed it: the aim point, the pointer the page reported, and what the
   * page says is under it. A miss is then a picture (`file`) and not only a sentence.
   */
  aim?: ChallengeAim;
  /**
   * What the press really did, read back at once: `clicked 3 times, checkbox still unchecked, no token`. The aim can be
   * right and the press still ignored, so this is the fact that tells the two apart in the row.
   */
  press?: string;
  /** The checkbox `checked` state after the last press: true, false, or null when no box was left to read. */
  checked?: boolean | null;
  /** Did a Turnstile response token appear after the press? */
  token?: boolean;
  /** The press that ran last: `plain`, `frame`, `off-centre`, `space`, `enter`, `hold`, `os`. */
  escalation?: string;
  /** What the generic engine found, in plain words: `found hls playlist, 1080p, 214 segments`. */
  generic?: string;
}

/**
 * One click attempt on a tick box, in the page's own units. `x`/`y` are the aim point in CSS pixels of the viewport (the
 * same units the mouse moves in), so a wrong coordinate space shows up here as a pointer that is nowhere near the aim.
 */
export interface ChallengeAim {
  /** Which attempt of the current round this was, from 1. */
  n?: number;
  /** The aim point: the measured box centre, or the frame point mapped into page pixels. */
  x: number;
  y: number;
  /** The pointer position the page itself reported at the click, when it reported one. */
  pointer?: [number, number];
  /** What `elementFromPoint` returned under the aim point: `iframe[challenges.cloudflare.com]`, `div#tick`, `body`. */
  under?: string;
  /** True when that element belongs to the challenge widget, not page chrome and not our own pointer ring. */
  onWidget?: boolean;
  /** The inner viewport size, in CSS pixels. */
  viewport?: [number, number];
  /** The page's device pixel ratio at the shot. */
  dpr?: number;
  /** The viewport picture with the aim point drawn on it, as a path the admin can open. */
  file?: string;
}

/**
 * The row's sentence for one attempt: `aim 512x340 · pointer at 512x340 · under it iframe[…] · picture perf/…png`. Null
 * when the sidecar sent no attempt, so a row with no photograph says nothing rather than an empty aim.
 */
export function aimSentence(aim: ChallengeAim | null | undefined): string | null {
  if (!aim) return null;
  const at = `${Math.round(aim.x)}x${Math.round(aim.y)}`;
  const bits = [`aim ${at}`];
  if (aim.pointer) bits.push(`pointer at ${Math.round(aim.pointer[0])}x${Math.round(aim.pointer[1])}`);
  if (aim.under) bits.push(`under it ${aim.under}${aim.onWidget === false ? " (not the widget)" : ""}`);
  if (aim.file) bits.push(`picture ${aim.file}`);
  return bits.join(" · ");
}

/** The plain sentence for each kind of challenge page. Null for an unknown kind: the page said nothing about itself. */
export function challengeKindNote(kind: ChallengeKind | undefined): string | null {
  switch (kind) {
    case "self":
      return "waiting for cloudflare to clear itself (no checkbox on the page)";
    case "widget":
      return "a tick box is on the page";
    case "image":
      return "an image puzzle is on the page";
    default:
      return null;
  }
}

/**
 * The hint for an interstitial that never clears: a datacenter address that Cloudflare flags cannot be talked past by any
 * amount of waiting. Said as "likely", never as a cause we did not see.
 */
export const CHALLENGE_IP_HINT =
  "hint: the container's IP address is likely flagged by cloudflare — send the browser through your own proxy with WEB_DL_PROXY, or run the downloader on your home box";

/**
 * The NopeCHA line for a row: `nopecha: loaded`, `nopecha: not used here (<why the humanizer has the job>)` or
 * `nopecha: not loaded (<why>)`. Null when the browser did not report it, so a capture that never started says nothing
 * rather than a wrong thing.
 */
export function nopechaLine(
  state: { loaded?: boolean; skipped?: boolean; detail?: string } | null | undefined,
): string | null {
  if (!state || typeof state.loaded !== "boolean") return null;
  const why = (state.detail ?? "").trim().replace(/^not loaded\s*/i, "").replace(/^\(|\)$/g, "").trim();
  // The source endpoint's Cloudflare challenge belongs to the browser's humanizer: this is not a fault.
  if (state.skipped) return `nopecha: not used here (${why || "the browser's humanizer has this challenge"})`;
  if (state.loaded) return "nopecha: loaded";
  return `nopecha: not loaded (${why || "the addon is not in the browser"})`;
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
  const outcome = challengeOutcome(info, took);
  // The sidecar's own sentence about its clicks is appended to every outcome, so a row that never clicked says why
  // without the container log: `no click was placed · the tick box was never found …`. The aim sentence follows it:
  // where the pointer went and what the page saw under it, so a missed box is readable in the row itself.
  const parts = [outcome];
  if (info.summary) parts.push(info.summary);
  const aim = aimSentence(info.aim);
  if (aim) parts.push(aim);
  return parts.join(" · ");
}

/** The words for one challenge outcome, without the sidecar's click sentence. */
function challengeOutcome(info: ChallengeInfo, took: string): string {
  // A page the sidecar classified speaks in the words it logged: "waiting for cloudflare to clear itself (no checkbox on
  // the page)" or "a tick box is on the page". That is what the owner needs to tell the two cases apart.
  if (info.note) {
    if (info.how === "unsolved") {
      const tried =
        info.clicks && info.clicks > 0
          ? ` — the browser's humanizer clicked ${info.clicks} time(s) in ${info.rounds ?? 1} round(s)`
          : "";
      return `challenge: unsolved after ${took} — ${info.note}${tried}`;
    }
    if (info.how === "click") {
      // The click case names the humanizer, so a row never suggests NopeCHA solved a Cloudflare challenge.
      const how =
        info.clicks && info.clicks > 0
          ? `the browser's humanizer clicked it ${info.clicks} time(s) in ${info.rounds ?? 1} round(s), cleared after`
          : "the browser's humanizer clicked it, cleared after";
      return `challenge: ${info.note} — ${how} ${took}`;
    }
    if (info.how === "cfsolve") return `challenge: ${info.note} — cleared by cfsolve after ${took}`;
    return `challenge: ${info.note} — cleared after ${took}`;
  }
  switch (info.how) {
    case "itself":
      return `challenge cleared itself in ${took}`;
    case "click":
      return `challenge cleared after the click in ${took}`;
    case "cfsolve":
      return `challenge cleared by cfsolve in ${took}`;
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
