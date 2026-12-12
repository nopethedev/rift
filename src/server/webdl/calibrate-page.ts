/**
 * Where the "open a live page and calibrate" action gets its page: any time, not only when a row is stuck.
 *
 * The owner names a host and Rift opens a page for it. The page comes from the newest host row that saved a page URL for
 * that host, else from the newest saved click for that host (its domain and first path segment). A host Rift has no page
 * for gets a clear 400 instead of a wrong page.
 *
 * `hostOf` is the only part that needs the host registry, and the two database calls are injected, so the rule is tested
 * without a browser and without a real row.
 */
import "server-only";
import { db } from "@/server/db";
import { findAdapter } from "./hosts";
import { WebdlError } from "./types";

/** `Download.magnet` of a host row holds the page URL behind this prefix (the manager writes it). */
export const HOST_PAGE_PREFIX = "webdl:";

export interface HostPage {
  pageUrl: string;
  host: string;
  /** Which record the page came from, for the one plain line the page shows. */
  from: "download" | "calibration";
}

/** `webdl:https://voe.sx/e/abc` → the page. Null for a torrent row, an empty value or a page that is not http(s). */
export function pageUrlFromMagnet(magnet: string | null | undefined): string | null {
  const raw = (magnet ?? "").trim();
  if (!raw.startsWith(HOST_PAGE_PREFIX)) return null;
  const page = raw.slice(HOST_PAGE_PREFIX.length).trim();
  try {
    const u = new URL(page);
    return /^https?:$/.test(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

/** `voe.sx` + `voe.sx/e/*` → `https://voe.sx/e`: the page shape a saved click was made on. */
export function pageFromPattern(domain: string, pattern: string): string | null {
  const host = (domain || pattern.split("/")[0] || "").trim();
  if (!host) return null;
  const rest = pattern
    .split("/")
    .slice(1)
    .join("/")
    .replace(/\/?\*$/, "")
    .replace(/\/+$/, "");
  return `https://${host}${rest ? `/${rest}` : ""}`;
}

/** The parts of the lookup a test replaces. */
export interface HostPageDeps {
  /** Host rows that saved a page URL, newest first. */
  downloads(limit: number): Promise<{ magnet: string | null }[]>;
  /** Saved clicks for one host, newest first. */
  calibrations(host: string): Promise<{ domain: string; pattern: string }[]>;
  /** Which host adapter handles this page, or null. */
  hostOf(pageUrl: string): string | null;
}

const hostOfPage = (pageUrl: string): string | null => {
  try {
    return findAdapter(pageUrl)?.id ?? null;
  } catch {
    return null;
  }
};

const defaultDeps: HostPageDeps = {
  async downloads(limit) {
    return db.download.findMany({
      where: { magnet: { startsWith: HOST_PAGE_PREFIX } },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: { magnet: true },
    });
  },
  async calibrations(host) {
    return db.calibration.findMany({
      where: { host },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { domain: true, pattern: true },
    });
  },
  hostOf: hostOfPage,
};

/**
 * A page to open for this host, or null when Rift has never seen a page for it. The newest row wins, so the owner lands on
 * the page he used last, not on an old one.
 */
export async function lastPageForHost(host: string, deps: Partial<HostPageDeps> = {}): Promise<HostPage | null> {
  const wanted = (host ?? "").trim();
  if (!wanted) throw new WebdlError("A calibrate action needs a host.", 400, "bad-calibration-host");
  const d: HostPageDeps = { ...defaultDeps, ...deps };
  for (const row of await d.downloads(50)) {
    const pageUrl = pageUrlFromMagnet(row.magnet);
    if (pageUrl && d.hostOf(pageUrl) === wanted) return { pageUrl, host: wanted, from: "download" };
  }
  for (const row of await d.calibrations(wanted)) {
    const pageUrl = pageFromPattern(row.domain, row.pattern);
    if (pageUrl && (d.hostOf(pageUrl) ?? wanted) === wanted) return { pageUrl, host: wanted, from: "calibration" };
  }
  return null;
}

/** One sentence for the page: which page was opened, and which record it came from. */
export const hostPageLine = (p: HostPage): string =>
  p.from === "download"
    ? `the page of the last ${p.host} row`
    : `the page of the last saved ${p.host} click`;
