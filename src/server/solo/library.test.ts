/** Two-way library sync between Rift Music and a Rift Solo app, against a real (throwaway) database. */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { songKey } from "@/lib/music-types";
import { getLibrary, putLibrary } from "./library";
import { emptyDoc, type Doc, type Track } from "./merge";
import { signedPath, validLink } from "./links";

const solo = (artist: string, title: string, id = `youtube:${title.replace(/\s/g, "")}`): Track => ({ id, title, artist, url: `https://www.youtube.com/watch?v=${id.slice(8)}`, durationSec: 200, engine: "phone" });
let profileId = "";

beforeEach(async () => {
  const user = await db.user.create({ data: { username: `u${Math.random().toString(36).slice(2)}`, passwordHash: "x", profiles: { create: { name: "A" } } }, include: { profiles: true } });
  profileId = user.profiles[0].id;
});

const saved = async () => (await db.musicSaved.findMany({ where: { profileId }, orderBy: { createdAt: "desc" } })).map((r) => r.title);
const playlists = async () => db.musicPlaylist.findMany({ where: { profileId }, include: { items: { orderBy: { position: "asc" } } } });
const riftLike = (artist: string, title: string) => db.musicSaved.create({ data: { profileId, extKey: songKey(artist, title), artist, title, durationSec: 200 } });
/** The app's side of a sync, without its item-by-item merge: read, edit, write. */
async function edit(change: (d: Doc) => void) {
  const got = await getLibrary(profileId);
  const d = structuredClone(got?.data ?? emptyDoc());
  change(d);
  await putLibrary(profileId, got?.version ?? 0, d);
  return (await getLibrary(profileId))!;
}

describe("Rift Solo library sync", () => {
  it("has nothing to give before either side has anything", async () => {
    expect(await getLibrary(profileId)).toBeNull();
  });

  it("brings the app's likes and playlists into Rift", async () => {
    await edit((d) => {
      d.liked = [solo("Daft Punk - Topic", "One More Time"), solo("Air", "La Femme d'Argent")];
      d.playlists = [{ id: "uuid-1", name: "Night drive", tracks: [solo("Kavinsky", "Nightcall")], createdAt: 1 }];
    });
    expect(await saved()).toEqual(["One More Time", "La Femme d'Argent"]);
    const [p] = await playlists();
    expect([p.name, p.items.map((i) => `${i.artist} – ${i.title}`)]).toEqual(["Night drive", ["Kavinsky – Nightcall"]]);
    expect((await db.musicSaved.findFirst({ where: { profileId, title: "One More Time" } }))!.artist).toBe("Daft Punk");
  });

  it("gives the app what was added in Rift, and keeps the app's own uploads", async () => {
    await edit((d) => { d.liked = [solo("Air", "Sexy Boy")]; });
    await riftLike("Moby", "Porcelain");
    const p = await db.musicPlaylist.create({ data: { profileId, name: "From the web", items: { create: [{ position: 0, title: "Teardrop", artist: "Massive Attack" }] } } });
    const { data } = (await getLibrary(profileId))!;
    expect(data.liked.map((t) => t.title)).toEqual(["Porcelain", "Sexy Boy"]);
    expect(data.liked[0]).toMatchObject({ source: "rift", engine: "rift", url: `rift:${songKey("Moby", "Porcelain")}` });
    expect(data.liked[1].url).toContain("youtube.com");
    expect(data.playlists).toMatchObject([{ id: p.id, name: "From the web", tracks: [{ title: "Teardrop" }] }]);
    expect(data.changes[`pl:${p.id}`]).toBeGreaterThan(0);
  });

  it("carries removals, renames and deletions from Rift to the app", async () => {
    const before = await edit((d) => {
      d.liked = [solo("Air", "Sexy Boy"), solo("Moby", "Porcelain")];
      d.playlists = [{ id: "uuid-1", name: "Old name", tracks: [solo("A", "one"), solo("B", "two")] }, { id: "uuid-2", name: "Doomed", tracks: [] }];
    });
    await db.musicSaved.deleteMany({ where: { profileId, title: "Sexy Boy" } });
    const [keep, drop] = (await playlists()).sort((a) => (a.name === "Old name" ? -1 : 1));
    await db.musicPlaylist.update({ where: { id: keep.id }, data: { name: "New name" } });
    await db.musicPlaylistItem.delete({ where: { id: keep.items[0].id } });
    await db.musicPlaylist.delete({ where: { id: drop.id } });
    const after = (await getLibrary(profileId))!;
    expect(after.version).toBe(before.version + 1);
    expect(after.data.liked.map((t) => t.title)).toEqual(["Porcelain"]);
    expect(after.data.playlists.map((p) => [p.id, p.name, p.tracks.map((t) => t.title)])).toEqual([["uuid-1", "New name", ["two"]]]);
    for (const k of ["like:youtube:SexyBoy", "pl:uuid-1", "pl:uuid-1:youtube:one", "pl:uuid-2"]) expect(after.data.changes[k], k).toBeGreaterThan(0);
  });

  it("carries removals, renames and deletions from the app to Rift", async () => {
    await edit((d) => {
      d.liked = [solo("Air", "Sexy Boy")];
      d.playlists = [{ id: "uuid-1", name: "Keep", tracks: [solo("A", "one")] }, { id: "uuid-2", name: "Doomed", tracks: [] }];
    });
    await edit((d) => {
      d.liked = [];
      d.playlists = [{ ...d.playlists[0], name: "Renamed", tracks: [solo("C", "three")] }];
    });
    expect(await saved()).toEqual([]);
    expect((await playlists()).map((p) => [p.name, p.items.map((i) => i.title)])).toEqual([["Renamed", ["three"]]]);
  });

  it("doesn't undo a change made on the website while the app was syncing", async () => {
    const got = await edit((d) => { d.liked = [solo("Air", "Sexy Boy")]; });
    await riftLike("Moby", "Porcelain"); // after the app read, before it writes
    await expect(putLibrary(profileId, got.version, got.data)).rejects.toMatchObject({ status: 409 });
    expect(await saved()).toContain("Porcelain");
  });

  it("shows a song liked on both sides once", async () => {
    await riftLike("Air", "Sexy Boy");
    const first = (await getLibrary(profileId))!; // server copy, merged by the app with its own like of the same song
    await putLibrary(profileId, first.version, { ...first.data, liked: [solo("Air", "Sexy Boy"), ...first.data.liked] });
    const { data } = (await getLibrary(profileId))!;
    expect(data.liked.map((t) => t.engine)).toEqual(["phone"]);
    expect(data.changes[`like:rift:${songKey("Air", "Sexy Boy")}`]).toBeGreaterThan(0);
    expect(await saved()).toEqual(["Sexy Boy"]);
  });

  it("changes nothing when nothing changed", async () => {
    const a = await edit((d) => { d.liked = [solo("Air", "Sexy Boy")]; });
    expect((await getLibrary(profileId))!.version).toBe(a.version);
  });
});

describe("playback links", () => {
  it("work for that file and user only, until they expire", () => {
    const now = 1_000_000;
    const url = new URL(signedPath("video", "file1", "user1", now), "http://x");
    expect(validLink("video", "file1", url.searchParams, now + 1000)).toBe("user1");
    expect(validLink("video", "file2", url.searchParams, now + 1000)).toBeNull();
    expect(validLink("audio", "file1", url.searchParams, now + 1000)).toBeNull();
    expect(validLink("video", "file1", url.searchParams, now + 9 * 3600_000)).toBeNull();
    url.searchParams.set("u", "user2");
    expect(validLink("video", "file1", url.searchParams, now + 1000)).toBeNull();
  });
});
