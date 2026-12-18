// Decides when a trailer may play and builds the YouTube embed URL. Pure helpers (no DOM at import time), unit tested.
// On weak or TV devices the UI shows the poster/backdrop instead of autoplaying the YouTube iframe; the trailer stays
// available on an explicit click (title page Trailer button, touch sheet play button).

/** Browsers and webviews that identify a TV, a TV box or a console. */
export const TV_UA = /SMART-TV|SmartTV|Tizen|Web0S|WebOS|NetCast|VIDAA|HbbTV|BRAVIA|AFT[A-Z]|Android ?TV|GoogleTV|CrKey|Roku|Xbox|PlayStation|Hisense|MiTV|AppleTV|tvOS|Fire TV/i;

export const isTvUserAgent = (ua: string | undefined): boolean => !!ua && TV_UA.test(ua);

export interface TrailerEnv {
  tvMode?: boolean;
  userAgent?: string;
  /** navigator.deviceMemory (GiB), Chromium only. */
  deviceMemory?: number;
  hardwareConcurrency?: number;
  reducedMotion?: boolean;
  saveData?: boolean;
  /** navigator.connection.effectiveType: slow-2g, 2g, 3g, 4g. */
  effectiveType?: string;
}

/** True when the device or its hints say not to autoplay a heavy video. */
export function isLowPowerDevice(env: TrailerEnv): boolean {
  if (env.tvMode || isTvUserAgent(env.userAgent)) return true;
  if (env.reducedMotion || env.saveData) return true;
  if (env.effectiveType && /^(slow-2g|2g|3g)$/i.test(env.effectiveType)) return true;
  const mem = env.deviceMemory;
  const cores = env.hardwareConcurrency;
  if (typeof mem === "number" && mem > 0 && mem <= 2) return true;
  if (typeof cores === "number" && cores > 0 && cores <= 2) return true;
  if (typeof mem === "number" && typeof cores === "number" && mem > 0 && cores > 0 && mem <= 4 && cores <= 4) return true;
  return false;
}

/** Read the browser hints. Safe on the server: returns an empty environment. */
export function readTrailerEnv(): TrailerEnv {
  if (typeof window === "undefined" || typeof navigator === "undefined" || typeof document === "undefined") return {};
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  let reducedMotion = false;
  if (typeof window.matchMedia === "function") {
    try {
      reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      /* ignore */
    }
  }
  return {
    tvMode: document.documentElement?.classList?.contains("tv") ?? false,
    userAgent: nav.userAgent ?? "",
    deviceMemory: typeof nav.deviceMemory === "number" ? nav.deviceMemory : undefined,
    hardwareConcurrency: typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : undefined,
    reducedMotion,
    saveData: nav.connection?.saveData === true,
    effectiveType: nav.connection?.effectiveType,
  };
}

export interface TrailerViewState {
  /** The page is in the foreground (document.visibilityState !== "hidden"). */
  visible: boolean;
  /** The player is on screen (IntersectionObserver). */
  inView: boolean;
  /** The owner clicked to play this trailer. */
  requested?: boolean;
}

/**
 * Whether the YouTube iframe may be mounted now. Ambient previews (hover, focus, sheet open) need a visible page, a
 * visible card and a capable device. An explicit request skips the low-power check but still stops off screen or in a
 * background tab.
 */
export function shouldMountTrailer(env: TrailerEnv, view: TrailerViewState): boolean {
  if (!view.visible || !view.inView) return false;
  if (view.requested) return true;
  return !isLowPowerDevice(env);
}

export interface TrailerEmbedOptions {
  /** Muted, looping, chrome-free preview (card hover). Default: full player with controls and sound. */
  ambient?: boolean;
  /** Weak device: ask YouTube for a lower resolution. */
  lowPower?: boolean;
}

/** YouTube's `vq` is a hint and may be ignored; it never breaks the embed. */
export function trailerEmbedUrl(key: string, opts: TrailerEmbedOptions = {}): string {
  const params = new URLSearchParams();
  params.set("autoplay", "1");
  params.set("rel", "0");
  params.set("modestbranding", "1");
  params.set("playsinline", "1");
  if (opts.ambient) {
    params.set("mute", "1");
    params.set("controls", "0");
    params.set("loop", "1");
    params.set("playlist", key);
    params.set("iv_load_policy", "3");
    params.set("disablekb", "1");
    params.set("vq", "small");
  } else if (opts.lowPower) {
    params.set("vq", "medium");
  }
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?${params.toString()}`;
}
