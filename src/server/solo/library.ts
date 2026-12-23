import "server-only";
import { db } from "../db";
import { HttpError } from "../api";
import { findLocalMatch } from "../music/catalog";
import { cleanArtist, dedupe, diff, emptyDoc, emptySeen, fromRift, keyOf, type Doc, type Rift, type Seen, type Track } from "./merge";

/** Reads and writes of one profile's library go one at a time. */
const locks = new Map<string, Promise<unknown>>();
function locked<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(profileId) ?? Promise.resolve()).then(fn, fn);
  locks.set(profileId, run.catch(() => {}));
  return run;
}

async function readRift(profileId: string): Promise<Rift> {
  const [liked, playlists] = await Promise.all([
    db.musicSaved.findMany({ where: { profileId }, orderBy: { createdAt: "desc" } }),
    db.musicPlaylist.findMany({ where: { profileId }, orderBy: { createdAt: "asc" }, include: { items: { orderBy: { position: "asc" } } } }),
  ]);
  return {
    liked: liked.map((r) => ({ title: r.title, artist: r.artist, durationSec: r.durationSec, artworkUrl: r.artworkUrl, candidate: r.candidate })),
    playlists: playlists.map((p) => ({
      id: p.id, name: p.name, createdAt: p.createdAt.getTime(), artworkUrl: p.artworkUrl, sourceUrl: p.sourceUrl,
      songs: p.items.map((i) => ({ title: i.title, artist: i.artist, durationSec: i.durationSec, artworkUrl: i.artworkUrl, candidate: i.candidate })),
    })),
  };
}

interface State { version: number; doc: Doc; seen: Seen; stored: boolean }

/** The stored document with whatever changed in Rift since folded in (a change bumps the version). */
async function current(profileId: string): Promise<State> {
  const row = await db.soloLibrary.findUnique({ where: { profileId } });
  const before: Doc = row ? JSON.parse(row.data) : emptyDoc();
  const r = fromRift(before, row ? JSON.parse(row.seen) : emptySeen(), await readRift(profileId), Date.now());
  if (!r.changed) return { version: row?.version ?? 0, doc: r.doc, seen: r.seen, stored: !!row };
  const version = (row?.version ?? 0) + 1;
  await save(profileId, version, r.doc, r.seen);
  return { version, doc: r.doc, seen: r.seen, stored: true };
}

async function save(profileId: string, version: number, doc: Doc, seen: Seen) {
  const data = { version, data: JSON.stringify(doc), seen: JSON.stringify(seen) };
  await db.soloLibrary.upsert({ where: { profileId }, create: { profileId, ...data }, update: data });
}

export const getLibrary = (profileId: string) =>
  locked(profileId, async () => {
    const s = await current(profileId);
    return s.stored ? { version: s.version, data: s.doc } : null;
  });

/** Stores an app's merged document and applies what it changed to Rift Music. */
export const putLibrary = (profileId: string, baseVersion: number, incoming: Doc) =>
  locked(profileId, async () => {
    const s = await current(profileId);
    if (baseVersion !== s.version) throw new HttpError(409, "The library changed; read it again");
    const doc = dedupe({ ...emptyDoc(), ...incoming }, Date.now());
    const ops = diff(s.doc, doc);
    const seen = await apply(profileId, ops, s.seen);
    const version = s.version + 1;
    await save(profileId, version, doc, seen);
    return { version };
  });

const http = (u: string | null | undefined) => (u && /^https?:\/\//i.test(u) && u.length < 2000 ? u : null);

/** The columns a Solo track becomes, matched to a library file when there is one. */
async function row(t: Track) {
  const artist = cleanArtist(t.artist).slice(0, 300);
  const title = t.title.slice(0, 300);
  const durationSec = t.durationSec || null;
  const local = await findLocalMatch(title, artist, durationSec ?? undefined).catch(() => null);
  return { title, artist, durationSec, artworkUrl: http(t.artworkUrl), trackId: local?.id ?? null };
}

async function apply(profileId: string, ops: ReturnType<typeof diff>, seen: Seen): Promise<Seen> {
  const next: Seen = structuredClone(seen);

  if (ops.unlike.length) await db.musicSaved.deleteMany({ where: { profileId, extKey: { in: ops.unlike } } });
  // The app lists newest first; keep that order in Rift.
  const now = Date.now();
  for (const [i, t] of ops.like.entries()) {
    const extKey = keyOf(t);
    await db.musicSaved.upsert({ where: { profileId_extKey: { profileId, extKey } }, create: { profileId, extKey, createdAt: new Date(now - i), ...(await row(t)) }, update: {} });
  }
  const gone = new Set(ops.unlike);
  next.liked = [...next.liked.filter((k) => !gone.has(k)), ...ops.like.map(keyOf)];

  const items = async (playlistId: string, tracks: Track[], from: number) => {
    for (const [i, t] of tracks.entries()) {
      const d = await row(t);
      await db.musicPlaylistItem.create({ data: { ...d, playlistId, position: from + i, availability: d.trackId ? "local" : null } });
    }
  };
  for (const p of ops.create) {
    const made = await db.musicPlaylist.create({ data: { profileId, name: p.name.slice(0, 120) || "Playlist", sourceUrl: http(p.importedFrom), artworkUrl: http(p.artworkUrl) } });
    const tracks = [...new Map(p.tracks.map((t) => [keyOf(t), t])).values()];
    await items(made.id, tracks, 0);
    next.playlists[p.id] = { riftId: made.id, name: made.name, keys: tracks.map(keyOf) };
  }
  for (const u of ops.update) {
    const s = next.playlists[u.id];
    if (!s || !(await db.musicPlaylist.findFirst({ where: { id: s.riftId, profileId }, select: { id: true } }))) continue;
    const have = await db.musicPlaylistItem.findMany({ where: { playlistId: s.riftId }, select: { id: true, artist: true, title: true, position: true }, orderBy: { position: "asc" } });
    const remove = new Set(u.remove);
    const dead = have.filter((i) => remove.has(keyOf(i))).map((i) => i.id);
    if (dead.length) await db.musicPlaylistItem.deleteMany({ where: { id: { in: dead } } });
    await items(s.riftId, u.add, (have.at(-1)?.position ?? -1) + 1);
    const name = u.name ? u.name.slice(0, 120) : s.name;
    await db.musicPlaylist.update({ where: { id: s.riftId }, data: { name, updatedAt: new Date() } });
    next.playlists[u.id] = { riftId: s.riftId, name, keys: [...new Set([...s.keys.filter((k) => !remove.has(k)), ...u.add.map(keyOf)])] };
  }
  for (const id of ops.delete) {
    const s = next.playlists[id];
    if (s) await db.musicPlaylist.deleteMany({ where: { id: s.riftId, profileId } });
    delete next.playlists[id];
  }
  return next;
}
