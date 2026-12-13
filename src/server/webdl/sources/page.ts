/**
 * The source page (`primesrc.me/api/v1/l?key=…`) as a calibration target.
 *
 * The source endpoint is not a video host: no adapter handles it, and it used to be refused by every "open a live page"
 * path. It is the one page that can fail before any host row exists, so it must be calibratable on its own. Its click is
 * saved under the host name `source`, which no host adapter can ever use.
 *
 * Two ways to name it, both from the owner's words on the test screen:
 *   - the full `/l?key=…` link he copied;
 *   - just the source domain (`primesrc.me`), which then uses the key Rift saw last, so the same page opens again.
 *
 * Everything here is pure: the source base and the last key are read at call time, so a test points them at a fixture.
 */
import { sourceBaseUrl } from "./primesrc";
import { SOURCE_CALIBRATION_HOST } from "../calibration";

/** The last `/l` key this process saw. In memory only: it is a shortcut for the owner, never a stored secret. */
let lastKey = "";

/** Remember the key of a source URL, so the source domain alone can open the same page again. Never throws. */
export function rememberSourceKey(url: string): void {
  try {
    const key = new URL(url).searchParams.get("key");
    if (key) lastKey = key;
  } catch {
    // A URL that does not parse has no key to remember.
  }
}

export const lastSourceKey = (): string => lastKey;

/** Tests only: forget the last key. */
export const forgetSourceKey = (): void => {
  lastKey = "";
};

/** The configured source base as a URL, or null when it is not a URL. */
function base(): URL | null {
  try {
    return new URL(sourceBaseUrl());
  } catch {
    return null;
  }
}

/**
 * Is this URL the source page rather than a video host page? True for the configured source host, and for any page whose
 * path ends in `/l` and that carries a `key` (the shape of the endpoint, whatever mirror it is on).
 */
export function isSourcePage(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const b = base();
  if (b && parsed.hostname === b.hostname) return true;
  return /\/l$/.test(parsed.pathname.replace(/\/+$/, "")) && parsed.searchParams.has("key");
}

/**
 * The source page to open, from what the owner typed. A full link is kept as it is; a bare domain (or a domain with no
 * key) becomes the `/l` page on that domain with the key Rift saw last. Null when there is nothing usable: the caller
 * then says in plain words what to paste.
 */
export function sourcePageUrl(raw: string): string | null {
  const text = (raw ?? "").trim();
  if (!text) {
    const b = base();
    return b && lastKey ? `${sourceBaseUrl()}/l?key=${encodeURIComponent(lastKey)}` : null;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text.replace(/^\/+/, "")}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  // A link with a key in it is exactly the page he copied: open that one.
  if (parsed.searchParams.has("key")) return parsed.toString();
  // A bare domain: use the configured `/l` endpoint when it is the same host, else the endpoint shape on that host.
  if (parsed.pathname === "/" || parsed.pathname === "") {
    if (!lastKey) return null;
    const b = base();
    const link = b && parsed.hostname === b.hostname ? `${sourceBaseUrl()}/l` : `${parsed.origin}/api/v1/l`;
    return `${link}?key=${encodeURIComponent(lastKey)}`;
  }
  return parsed.toString();
}

/** The host name a point on this page is saved under: `source`, or the name the caller gave for a host page. */
export const calibrationHostFor = (url: string, fallback: string): string =>
  isSourcePage(url) ? SOURCE_CALIBRATION_HOST : fallback;

/** One line for the page and the row: which page a source calibration belongs to. */
export const sourcePageLabel = (domain: string): string => `the source page on ${domain}`;
