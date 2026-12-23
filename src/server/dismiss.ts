import "server-only";
import { db } from "./db";

export type DismissTarget = { titleId: string } | { tmdbId: number; mediaType: "movie" | "tv" };

/** Takes a title out of Continue Watching, wherever it was watched (library files and Rift Solo's own sources). */
export async function dismissTitle(profileId: string, target: DismissTarget): Promise<number> {
  const title = "titleId" in target
    ? await db.title.findUnique({ where: { id: target.titleId }, select: { id: true, tmdbId: true, type: true } })
    : await db.title.findFirst({ where: { tmdbId: target.tmdbId, type: target.mediaType === "tv" ? "show" : "movie" }, select: { id: true, tmdbId: true, type: true } });
  const titleId = "titleId" in target ? target.titleId : title?.id;
  const ext = "titleId" in target ? (title?.tmdbId ? { tmdbId: title.tmdbId, mediaType: title.type === "show" ? "tv" : "movie" } : null) : target;
  // Raw timestamps matter: `updatedAt` orders the row, and the show's latest entry decides whether it is hidden.
  const [rows, others] = await Promise.all([
    titleId ? db.watchProgress.findMany({ where: { profileId, titleId, hidden: false }, select: { id: true, updatedAt: true } }) : [],
    ext ? db.externalProgress.findMany({ where: { profileId, tmdbId: ext.tmdbId, mediaType: ext.mediaType, hidden: false }, select: { id: true, updatedAt: true } }) : [],
  ]);
  await db.$transaction([
    ...rows.map((r) => db.watchProgress.update({ where: { id: r.id }, data: { hidden: true, updatedAt: r.updatedAt } })),
    ...others.map((r) => db.externalProgress.update({ where: { id: r.id }, data: { hidden: true, updatedAt: r.updatedAt } })),
  ]);
  return rows.length + others.length;
}
