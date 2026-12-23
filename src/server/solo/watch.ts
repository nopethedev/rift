/** Rift Solo's Watch: Continue Watching and My List shared with Rift, and playing what's in the library. */
import "server-only";
import { existsSync } from "node:fs";
import { db } from "../db";
import { HttpError } from "../api";
import { continueWatching, recentlyAdded } from "../catalog";
import { dismissTitle } from "../dismiss";
import { findLocalMatch } from "../music/catalog";
import { musicMode } from "../music/config";
import { getSettings } from "../settings";
import { tmdb } from "../tmdb";
import type { CardItem } from "@/lib/types";
import { signedPath } from "./links";

export type Kind = "movie" | "tv";
export interface Target { tmdbId: number; kind: Kind; season?: number; episode?: number }

const posterUrl = (path: string | null | undefined) => (path ? `https://image.tmdb.org/t/p/w342${path}` : null);
/** Only TMDB poster paths are stored (that's what the web app can show). */
export const posterPathOf = (url: string | null | undefined) => /^https:\/\/image\.tmdb\.org\/t\/p\/\w+(\/[\w-]+\.(?:jpg|png|webp))$/.exec(url ?? "")?.[1] ?? null;

const item = (c: CardItem) => ({
  tmdbId: c.tmdbId!, kind: c.type, title: c.title, year: c.year ?? null, posterUrl: posterUrl(c.posterPath),
  season: c.episode?.season ?? null, episode: c.episode?.number ?? null,
  positionSec: c.progress?.position ?? 0, durationSec: c.progress?.duration ?? 0, onServer: c.available,
});

export async function feed(profileId: string) {
  const [watching, list, library] = await Promise.all([
    continueWatching(profileId),
    db.watchlistItem.findMany({ where: { profileId }, orderBy: { createdAt: "desc" }, take: 100 }),
    recentlyAdded(40),
  ]);
  return {
    continueWatching: watching.filter((c) => c.tmdbId).map(item),
    myList: list.map((r) => ({ tmdbId: r.tmdbId, kind: r.mediaType as Kind, title: r.title, posterUrl: posterUrl(r.posterPath) })),
    library: library.filter((c) => c.tmdbId).map(item),
  };
}

/** The library file for a movie or episode, if it is on disk. */
async function localFile(t: Target) {
  const title = await db.title.findFirst({ where: { tmdbId: t.tmdbId, type: t.kind === "tv" ? "show" : "movie" }, select: { id: true } });
  if (!title) return null;
  const files = await db.mediaFile.findMany({
    where: { status: "ready", ...(t.kind === "tv" ? { episode: { titleId: title.id, season: t.season ?? 1, number: t.episode ?? 1 } } : { titleId: title.id }) },
    include: { subtitles: { orderBy: { createdAt: "asc" } } },
  });
  const file = files.find((f) => existsSync(f.path));
  return file ? { file, titleId: title.id } : null;
}

const externalKey = (profileId: string, t: Target) => ({ profileId, mediaType: t.kind, tmdbId: t.tmdbId, season: t.kind === "tv" ? (t.season ?? 1) : 0, episode: t.kind === "tv" ? (t.episode ?? 1) : 0 });

export async function saveProgress(profileId: string, t: Target & { title: string; posterUrl?: string | null; episodeName?: string | null; positionSec: number; durationSec: number }) {
  const local = await localFile(t);
  const duration = t.durationSec || local?.file.durationSec || 0;
  const completed = duration > 0 && (t.positionSec / duration > 0.92 || duration - t.positionSec < 90);
  const positionSec = completed ? 0 : t.positionSec;
  const key = externalKey(profileId, t);
  if (local) {
    const f = local.file;
    await db.watchProgress.upsert({
      where: { profileId_mediaFileId: { profileId, mediaFileId: f.id } },
      create: { profileId, mediaFileId: f.id, titleId: local.titleId, episodeId: f.episodeId, positionSec, durationSec: duration, completed },
      update: { positionSec, durationSec: duration, completed, hidden: false },
    });
    await db.externalProgress.deleteMany({ where: key });
    return { ok: true, completed };
  }
  const where = { profileId_mediaType_tmdbId_season_episode: key };
  const existing = await db.externalProgress.findUnique({ where, select: { posterPath: true } });
  let posterPath = posterPathOf(t.posterUrl) ?? existing?.posterPath ?? null;
  if (!posterPath && !existing) posterPath = await tmdb<{ poster_path?: string }>(`/${t.kind}/${t.tmdbId}`).then((d) => d.poster_path ?? null).catch(() => null);
  const data = { title: t.title, posterPath, episodeName: t.episodeName ?? null, positionSec, durationSec: duration, completed, hidden: false };
  await db.externalProgress.upsert({ where, create: { ...key, ...data }, update: data });
  return { ok: true, completed };
}

export const remove = (profileId: string, t: { tmdbId: number; kind: Kind }) => dismissTitle(profileId, { tmdbId: t.tmdbId, mediaType: t.kind });

export async function setListed(profileId: string, t: { tmdbId: number; kind: Kind; title: string; posterUrl?: string | null }, on: boolean) {
  const where = { profileId, tmdbId: t.tmdbId, mediaType: t.kind };
  if (!on) await db.watchlistItem.deleteMany({ where });
  else await db.watchlistItem.upsert({ where: { profileId_tmdbId_mediaType: where }, create: { ...where, title: t.title, posterPath: posterPathOf(t.posterUrl) }, update: {} });
  return { ok: true };
}

/** How to play a title from the library, or 404 when it isn't there (the app then uses its own sources). */
export async function playVideo(profileId: string, userId: string, t: Target) {
  const local = await localFile(t);
  if (!local) throw new HttpError(404, "Not in the library");
  const f = local.file;
  const [own, ext] = await Promise.all([
    db.watchProgress.findUnique({ where: { profileId_mediaFileId: { profileId, mediaFileId: f.id } } }),
    db.externalProgress.findUnique({ where: { profileId_mediaType_tmdbId_season_episode: externalKey(profileId, t) } }),
  ]);
  const latest = ext && (!own || ext.updatedAt > own.updatedAt) ? ext : own;
  return {
    url: signedPath("video", f.id, userId),
    durationSec: f.durationSec ?? 0,
    resumeSec: latest && !latest.completed && latest.positionSec > 10 ? latest.positionSec : 0,
    subtitles: f.subtitles.filter((s) => s.status === "ready").map((s) => ({ label: s.label, language: s.language ?? "und", url: signedPath("sub", s.id, userId) })),
  };
}

/** Codecs ExoPlayer and Lavaplayer can't play; the app finds those songs itself. */
const UNPLAYABLE = /wma|alac|aiff|pcm_s24be|pcm_s16be/i;

export async function playSong(user: { id: string; role: "ADMIN" | "USER" }, q: { title: string; artist: string; durationSec?: number }) {
  if (!musicMode(await getSettings(), user).local) throw new HttpError(404, "The library is off");
  const match = await findLocalMatch(q.title, q.artist, q.durationSec);
  const t = match && (await db.musicTrack.findUnique({ where: { id: match.id }, select: { id: true, codec: true, container: true, durationSec: true } }));
  if (!t || UNPLAYABLE.test(`${t.codec ?? ""} ${t.container ?? ""}`)) throw new HttpError(404, "Not in the library");
  return { url: signedPath("audio", t.id, user.id), durationSec: t.durationSec };
}
