/**
 * Saved manual clicks ("calibrations") for a host page the automatic path could not handle.
 *
 * The owner clicks the captcha tick box, or the element that makes the player ask for the video, on the live frame. That
 * point is saved for that host and URL pattern only, and a later run applies it after its own automatic attempt failed.
 * A click is never applied to another host, never applied when the automatic attempt already worked, and never applied
 * after the owner deletes it.
 *
 * The point is stored as a fraction of the frame (0..1), so a different frame size on a later run still lands on the same
 * spot. `width`/`height` are kept as a record of the frame the owner clicked on.
 */
import "server-only";
import { db } from "@/server/db";
import { WebdlError } from "./types";

/** `challenge` = get past the captcha page. `extract` = make the player ask for the video file. */
export type CalibrationPurpose = "challenge" | "extract";

/**
 * The host name a source-page calibration is saved under. The source page (`primesrc.me/api/v1/l?key=…`) is not a video
 * host, so it gets its own name: a saved source click can never be picked up by a host row, and a host click can never be
 * picked up by the source step. The pattern still carries the domain, so two source mirrors never share a point.
 */
export const SOURCE_CALIBRATION_HOST = "source";

/** Is this saved click for the source page rather than a video host? */
export const isSourceCalibration = (c: { host: string }): boolean => c.host === SOURCE_CALIBRATION_HOST;

export const CALIBRATION_PURPOSES: CalibrationPurpose[] = ["challenge", "extract"];

export interface CalibrationPoint {
  /** Click point, as a fraction of the frame width (0..1). */
  x: number;
  /** Click point, as a fraction of the frame height (0..1). */
  y: number;
  /** Frame size the owner clicked on, in pixels (a record, not used for the click). */
  width: number;
  height: number;
}

export interface SavedCalibration extends CalibrationPoint {
  id: string;
  host: string;
  domain: string;
  pattern: string;
  purpose: CalibrationPurpose;
  uses: number;
  createdAt: string;
  lastUsedAt: string | null;
}

/** One line for the page: the pattern plus what the click is for. */
export const calibrationLabel = (c: SavedCalibration): string => `${c.pattern} · ${c.purpose}`;

/**
 * What a saved click is for, in plain words. The owner sees this next to every saved spot and in the live page, so a row of
 * numbers never has to be decoded.
 */
export function calibrationPurposeLabel(purpose: CalibrationPurpose | string | null | undefined): string {
  return purpose === "extract" ? "start the video" : "get past the captcha";
}

/**
 * What a saved click would be for, given how the automatic attempt ended. Null when the automatic attempt worked: a saved
 * click must never override a success. `challenge` when the captcha page stayed up, `extract` when the player asked for no
 * video file.
 */
export function calibrationPurposeFor(input: { found: boolean; challenge: string }): CalibrationPurpose | null {
  if (input.found) return null;
  return input.challenge === "unsolved" ? "challenge" : "extract";
}

/** `https://voe.sx/e/abc123?x=1` → `voe.sx/e/*`. A page with no path gives `voe.sx/*`. */
export function calibrationPattern(url: string): string {
  const u = new URL(url);
  const first = u.pathname.split("/").filter(Boolean)[0];
  return first ? `${u.hostname}/${first}/*` : `${u.hostname}/*`;
}

/** Does a saved pattern cover this page? Hostname and first path segment must match exactly. */
export function patternMatches(pattern: string, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const [domain, ...rest] = pattern.split("/");
  if (!domain || domain !== parsed.hostname) return false;
  const want = rest.join("/").replace(/\*$/, "").replace(/\/$/, "");
  if (!want) return true;
  const have = parsed.pathname.replace(/^\//, "").replace(/\/$/, "");
  return have === want || have.startsWith(`${want}/`);
}

/**
 * Check a click point from the page. A point outside the frame, a zero size or a non-number is a 400: the page must send
 * what it really saw, and a bad point must never be saved or clicked.
 */
export function readPoint(input: Partial<CalibrationPoint> | null | undefined): CalibrationPoint {
  const { x, y, width, height } = input ?? {};
  const bad = (why: string) => new WebdlError(`The click point is not usable: ${why}.`, 400, "bad-calibration-point");
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw bad("the position must be two numbers");
  }
  if (x < 0 || x > 1 || y < 0 || y > 1) throw bad("the position must be inside the frame (0 to 1)");
  if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw bad("the frame size must be two numbers");
  }
  if (width < 1 || height < 1) throw bad("the frame size must be at least 1 pixel");
  return { x, y, width: Math.round(width), height: Math.round(height) };
}

/** Read a database row back into the shape the page and the engine use. */
function toSaved(row: {
  id: string;
  host: string;
  domain: string;
  pattern: string;
  purpose: string;
  x: number;
  y: number;
  width: number;
  height: number;
  uses: number;
  createdAt: Date;
  lastUsedAt: Date | null;
}): SavedCalibration {
  return {
    id: row.id,
    host: row.host,
    domain: row.domain,
    pattern: row.pattern,
    purpose: row.purpose === "extract" ? "extract" : "challenge",
    x: row.x,
    y: row.y,
    width: row.width,
    height: row.height,
    uses: row.uses,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

/**
 * The click to use for this page, or null. The newest one wins; a row for another host, another purpose or another page
 * is never returned. This does not count as a use: only a run that really applies it does.
 */
export async function findCalibration(input: { host: string; url: string; purpose: CalibrationPurpose }): Promise<SavedCalibration | null> {
  const rows = await db.calibration.findMany({
    where: { host: input.host, purpose: input.purpose },
    orderBy: { createdAt: "desc" },
  });
  const hit = rows.find((row) => patternMatches(row.pattern, input.url));
  return hit ? toSaved(hit) : null;
}

/** Count one real use: the calibration was handed to a browser that then ran it. */
export async function markCalibrationUsed(id: string): Promise<void> {
  await db.calibration
    .update({ where: { id }, data: { uses: { increment: 1 }, lastUsedAt: new Date() } })
    .catch(() => undefined);
}

/** Save a click the owner proved on the live frame. The same host + pattern + purpose is replaced, not duplicated. */
export async function saveCalibration(input: {
  host: string;
  url: string;
  purpose: CalibrationPurpose;
  point: Partial<CalibrationPoint>;
}): Promise<SavedCalibration> {
  const point = readPoint(input.point);
  const domain = new URL(input.url).hostname;
  const pattern = calibrationPattern(input.url);
  if (!input.host.trim()) throw new WebdlError("A calibration needs a host.", 400, "bad-calibration-host");
  await db.calibration.deleteMany({ where: { host: input.host, pattern, purpose: input.purpose } });
  const row = await db.calibration.create({
    data: {
      host: input.host,
      domain,
      pattern,
      purpose: input.purpose,
      x: point.x,
      y: point.y,
      width: point.width,
      height: point.height,
    },
  });
  return toSaved(row);
}

/** Every saved click, newest first; one host only when `host` is given. */
export async function listCalibrations(host?: string): Promise<SavedCalibration[]> {
  const rows = await db.calibration.findMany({
    where: host ? { host } : undefined,
    orderBy: [{ createdAt: "desc" }],
    take: 200,
  });
  return rows.map(toSaved);
}

/** Delete one saved click. False means it was already gone: the run never uses it either way. */
export async function deleteCalibration(id: string): Promise<boolean> {
  const { count } = await db.calibration.deleteMany({ where: { id } });
  return count > 0;
}
