/**
 * Keeps one Rift profile's music in step with the library document its Rift Solo apps sync.
 *
 * Solo merges documents item by item using `changes` (when each item last changed). Rift Music has no such record, so the
 * server remembers which songs were in Rift at the last sync (`Seen`) and compares:
 *  - in Rift now but not then → added on Rift: put it in the document;
 *  - then but not now → removed on Rift: take it out;
 *  - in the app's new document but not the old one (or the reverse) → added / removed in Solo: apply to Rift.
 * Songs are the same song when `songKey(artist, title)` matches, whatever upload each side picked.
 * This file is the pure part; library.ts reads and writes the database.
 */
import { songKey } from "@/lib/music-types";

export interface Track { id: string; title: string; artist: string; durationSec?: number; url: string; artworkUrl?: string | null; source?: string; engine?: string }
export interface SPlaylist { id: string; name: string; tracks: Track[]; createdAt?: number; artworkUrl?: string | null; importedFrom?: string | null }
export interface Doc {
  liked: Track[];
  playlists: SPlaylist[];
  changes: Record<string, number>;
  /** Everything else (history, stats, follows...) is only carried between the apps. */
  [other: string]: unknown;
}
export interface RiftSong { title: string; artist: string; durationSec: number | null; artworkUrl: string | null; candidate: string | null }
export interface RiftPlaylist { id: string; name: string; createdAt: number; artworkUrl: string | null; sourceUrl: string | null; songs: RiftSong[] }
export interface Rift { liked: RiftSong[]; playlists: RiftPlaylist[] }
export interface Seen { liked: string[]; playlists: Record<string, { riftId: string; name: string; keys: string[] }> }

export const emptyDoc = (): Doc => ({ liked: [], recent: [], playlists: [], plays: 0, stats: {}, followed: [], excluded: [], changes: {} });
export const emptySeen = (): Seen => ({ liked: [], playlists: {} });

/** YouTube's auto-generated artist channels are called "Artist - Topic". */
export const cleanArtist = (artist: string) => artist.replace(/\s+-\s+Topic$/i, "").trim() || "Unknown artist";
export const keyOf = (t: { artist: string; title: string }) => songKey(cleanArtist(t.artist), t.title);

const webUrl = (u: string | null) => (u && /^https?:\/\//i.test(u) ? u : null);

/** A Rift song as Solo knows songs. Without a web source Solo finds it by artist and title (source "rift"). */
export function toTrack(s: RiftSong): Track {
  let url: string | null = null;
  let id: string | null = null;
  try {
    const c = s.candidate ? (JSON.parse(s.candidate) as { url?: string; sourceId?: string }) : null;
    const host = c?.url ? new URL(c.url).hostname.replace(/^(www|music|m)\./, "") : "";
    if (c?.url && c.sourceId && ["youtube.com", "youtu.be", "soundcloud.com"].includes(host)) {
      url = c.url;
      id = c.sourceId.replace(/^lavalink:(\w+):/, "$1:"); // "lavalink:youtube:abc" is Solo's "youtube:abc"
    }
  } catch { /* unusable candidate: find it by name */ }
  const key = keyOf(s);
  return {
    id: id ?? `rift:${key}`, url: url ?? `rift:${key}`, source: id ? id.split(":")[0] : "rift", engine: "rift",
    title: s.title, artist: s.artist, durationSec: Math.round(s.durationSec ?? 0), artworkUrl: webUrl(s.artworkUrl),
  };
}

const unique = (keys: string[]) => [...new Set(keys)];

/** Folds what changed in Rift since the last sync into the document. */
export function fromRift(doc: Doc, seen: Seen, rift: Rift, now: number): { doc: Doc; seen: Seen; changed: boolean } {
  const d: Doc = structuredClone(doc);
  let changed = false;
  const mark = (k: string) => { d.changes[k] = now; changed = true; };

  /** Applies Rift's additions and removals to one list of tracks. Returns the keys Rift has now. */
  const reconcile = (list: Track[], before: string[], songs: RiftSong[], changeKey: (t: Track) => string, addFirst: boolean): [Track[], string[]] => {
    const nowSongs = new Map(songs.map((s) => [keyOf(s), s]));
    const had = new Set(before);
    let out = list.filter((t) => {
      const k = keyOf(t);
      if (!had.has(k) || nowSongs.has(k)) return true;
      mark(changeKey(t)); // removed in Rift
      return false;
    });
    const present = new Set(out.map(keyOf));
    const added = [...nowSongs].filter(([k]) => !had.has(k) && !present.has(k)).map(([, s]) => toTrack(s));
    added.forEach((t) => mark(changeKey(t)));
    out = addFirst ? [...added, ...out] : [...out, ...added];
    return [out, unique([...nowSongs.keys()])];
  };

  const [liked, likedKeys] = reconcile(d.liked, seen.liked, rift.liked, (t) => `like:${t.id}`, true);
  d.liked = liked;
  const next: Seen = { liked: likedKeys, playlists: {} };

  const riftById = new Map(rift.playlists.map((p) => [p.id, p]));
  const mapped = new Set<string>();
  for (const [id, s] of Object.entries(seen.playlists)) {
    const r = riftById.get(s.riftId);
    const p = d.playlists.find((x) => x.id === id);
    if (!r) {
      if (p) { d.playlists = d.playlists.filter((x) => x.id !== id); mark(`pl:${id}`); } // deleted in Rift
      continue;
    }
    mapped.add(r.id);
    if (!p) continue;
    if (r.name !== s.name) { p.name = r.name; mark(`pl:${id}`); }
    const [tracks, keys] = reconcile(p.tracks, s.keys, r.songs, (t) => `pl:${id}:${t.id}`, false);
    p.tracks = tracks;
    next.playlists[id] = { riftId: r.id, name: r.name, keys };
  }
  for (const r of rift.playlists) {
    if (mapped.has(r.id)) continue;
    const tracks = r.songs.map(toTrack);
    d.playlists = d.playlists.filter((x) => x.id !== r.id);
    d.playlists.push({ id: r.id, name: r.name, tracks, createdAt: r.createdAt, artworkUrl: webUrl(r.artworkUrl), importedFrom: r.sourceUrl });
    mark(`pl:${r.id}`);
    tracks.forEach((t) => mark(`pl:${r.id}:${t.id}`));
    next.playlists[r.id] = { riftId: r.id, name: r.name, keys: unique(tracks.map(keyOf)) };
  }
  return { doc: d, seen: next, changed };
}

/**
 * The same song liked on both sides before the first sync shows up twice (the app's upload and Rift's). Drops the copy
 * the server added, and marks it removed so the apps drop it too.
 */
export function dedupe(doc: Doc, now: number): Doc {
  const d: Doc = structuredClone(doc);
  const clean = (list: Track[], changeKey: (t: Track) => string) => {
    const own = new Set(list.filter((t) => t.engine !== "rift").map(keyOf));
    return list.filter((t) => {
      if (t.engine !== "rift" || !own.has(keyOf(t))) return true;
      if (!list.some((x) => x !== t && x.id === t.id)) d.changes[changeKey(t)] = now;
      return false;
    });
  };
  d.liked = clean(d.liked, (t) => `like:${t.id}`);
  d.playlists = d.playlists.map((p) => ({ ...p, tracks: clean(p.tracks, (t) => `pl:${p.id}:${t.id}`) }));
  return d;
}

export interface Ops {
  like: Track[];
  unlike: string[];
  create: SPlaylist[];
  update: { id: string; name: string | null; add: Track[]; remove: string[] }[];
  delete: string[];
}

const byKey = (list: Track[]) => new Map(list.map((t) => [keyOf(t), t]));

/** What the app changed (old document → new one), as edits to make in Rift. */
export function diff(before: Doc, after: Doc): Ops {
  const a = byKey(before.liked), b = byKey(after.liked);
  const ops: Ops = { like: [...b].filter(([k]) => !a.has(k)).map(([, t]) => t), unlike: [...a.keys()].filter((k) => !b.has(k)), create: [], update: [], delete: [] };
  const old = new Map(before.playlists.map((p) => [p.id, p]));
  for (const p of after.playlists) {
    const o = old.get(p.id);
    if (!o) { ops.create.push(p); continue; }
    const x = byKey(o.tracks), y = byKey(p.tracks);
    const add = [...y].filter(([k]) => !x.has(k)).map(([, t]) => t);
    const remove = [...x.keys()].filter((k) => !y.has(k));
    const name = p.name !== o.name ? p.name : null;
    if (add.length || remove.length || name) ops.update.push({ id: p.id, name, add, remove });
  }
  const kept = new Set(after.playlists.map((p) => p.id));
  ops.delete = before.playlists.filter((p) => !kept.has(p.id)).map((p) => p.id);
  return ops;
}
