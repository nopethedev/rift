/**
 * Where an on-demand stream may get its bytes: an existing library file, the torrent client, or a stored web host page.
 * All lookups live here so the route only asks yes/no questions.
 */
import "server-only";
import { existsSync } from "node:fs";
import path from "node:path";
import { db } from "./db";

/** The page URL a download came from, stored by the downloader as `magnet = "webdl:<pageUrl>"`. */
export const WEB_SOURCE_PREFIX = "webdl:";

export const pageUrlFromMagnet = (magnet?: string | null): string | null =>
  magnet?.startsWith(WEB_SOURCE_PREFIX) ? magnet.slice(WEB_SOURCE_PREFIX.length) || null : null;

/** A library file for this title that is on disk right now (any setting plays it directly). */
export async function localFileForTitle(type: "movie" | "tv", tmdbId: number): Promise<{ fileId: string } | null> {
  const title = await db.title.findFirst({
    where: { tmdbId, type: type === "tv" ? "show" : "movie" },
    select: { id: true },
  });
  if (!title) return null;
  const files = await db.mediaFile.findMany({ where: { titleId: title.id, status: { not: "missing" } }, select: { id: true, path: true } });
  for (const f of files) if (f.path && existsSync(f.path)) return { fileId: f.id };
  return null;
}

/**
 * The stored web host page for a title: a host download row with this TMDB id. The newest row wins; for a TV episode a row
 * of the same season is preferred.
 */
export async function webPageForTitle(type: "movie" | "tv", tmdbId: number, season?: number): Promise<string | null> {
  const rows = await db.download.findMany({
    where: { tmdbId, mediaType: type, magnet: { startsWith: WEB_SOURCE_PREFIX } },
    orderBy: { createdAt: "desc" },
    select: { magnet: true, season: true },
  });
  const sameSeason = season === undefined ? rows : rows.filter((r) => r.season === season);
  const pool = sameSeason.length ? sameSeason : season === undefined ? rows : [];
  for (const r of pool) {
    const page = pageUrlFromMagnet(r.magnet);
    if (page) return page;
  }
  return null;
}

/** The stored web host page for a library file: the download row whose save path is that file. */
export async function webPageForFile(fileId: string): Promise<string | null> {
  const file = await db.mediaFile.findUnique({ where: { id: fileId }, select: { path: true } });
  if (!file?.path) return null;
  const row = await db.download.findFirst({
    where: { savePath: path.resolve(file.path), magnet: { startsWith: WEB_SOURCE_PREFIX } },
    orderBy: { createdAt: "desc" },
    select: { magnet: true },
  });
  return pageUrlFromMagnet(row?.magnet);
}
