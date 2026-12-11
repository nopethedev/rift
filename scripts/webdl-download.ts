#!/usr/bin/env tsx
/**
 * One host link, from the page to a library file, on the command line (same code as Admin → Add media → From a video host).
 *
 *   npx tsx --conditions=react-server scripts/webdl-download.ts https://streamtape.com/e/XXXX --max-mb 40
 *   npx tsx --conditions=react-server scripts/webdl-download.ts <page> --cache data/stream.json --save-cache data/stream.json
 *
 * `--cache <file>` skips resolution: the media URL, its headers and the page URL come from a JSON file written by an
 * earlier run (`--save-cache`). No browser is opened in that case.
 *
 * Needs DATABASE_URL, DATA_DIR and MEDIA_DIR like the app. Prints each stage and the job status changes.
 */
import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { resolveHostUrl } from "../src/server/webdl/resolve";
import type { ResolvedStream } from "../src/server/webdl/types";

// src/server/db.ts builds its Prisma adapter with `require`, which ESM does not define. This file is run by tsx, so it
// gives the module a working `require` before the database module is loaded (dynamic import, after the line below).
const nodeRequire = createRequire(import.meta.url);
(globalThis as { require?: typeof nodeRequire }).require ??= nodeRequire;
const { db } = await import("../src/server/db");
const { cachedStream, startHostDownload } = await import("../src/server/webdl/manager");

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(["cache", "save-cache", "name", "tmdb", "season", "episode", "max-mb"]);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);
/** The page URL: the first argument that is not a flag and not a flag's value. */
const page = (() => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (VALUE_FLAGS.has(a.slice(2))) i++;
      continue;
    }
    return a;
  }
  return undefined;
})();

const redact = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, /cookie/i.test(k) ? `${v.split(";").length} cookie(s)` : v]));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function resolveOrLoad(): Promise<{ stream: ResolvedStream; how: string }> {
  const cacheFile = flag("cache");
  if (cacheFile) {
    const raw = JSON.parse(await readFile(cacheFile, "utf8")) as ResolvedStream;
    if (!raw.url || !raw.headers) throw new Error(`${cacheFile} has no url/headers`);
    console.log(`cache:     ${cacheFile} (resolution skipped)`);
    return { stream: raw, how: "cache" };
  }
  if (!page) throw new Error("usage: tsx scripts/webdl-download.ts <page url> [--max-mb 40] [--cache f] [--save-cache f]");
  const started = Date.now();
  const { stream, capture } = await resolveHostUrl(page);
  console.log(`host:      ${stream.host}`);
  console.log(`page:      ${stream.pageUrl}`);
  console.log(`kind:      ${stream.kind}${stream.live ? " (LIVE)" : ""}`);
  console.log(`stream:    ${stream.url}`);
  console.log(`headers:   ${JSON.stringify(redact(stream.headers))}`);
  console.log(`challenge: ${capture.challenge}  requests seen: ${capture.requests.length}  took: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  for (const note of stream.notes) console.log(`note:      ${note}`);
  const save = flag("save-cache");
  if (save) {
    await mkdir(path.dirname(save), { recursive: true });
    await writeFile(save, JSON.stringify(stream, null, 2));
    console.log(`cache:     saved to ${save}`);
  }
  return { stream, how: "browser" };
}

async function main() {
  const { stream } = await resolveOrLoad();
  const cached = page ? cachedStream(page) : undefined;
  console.log(`resolution: ${cached ? "cached in this process" : "fresh request will be made"}`);

  const maxMb = Number(flag("max-mb") ?? 0);
  const tmdbId = Number(flag("tmdb") ?? 0);
  const season = flag("season") ? Number(flag("season")) : undefined;
  const episode = flag("episode") ? Number(flag("episode")) : undefined;
  const job = await startHostDownload({
    stream,
    url: stream.pageUrl,
    name: flag("name"),
    tmdbId: tmdbId || undefined,
    mediaType: has("tv") ? "tv" : has("movie") ? "movie" : undefined,
    season,
    episode,
    limitBytes: maxMb > 0 ? Math.round(maxMb * 1024 * 1024) : undefined,
  });
  console.log(`job:       ${job.id} "${job.name}"`);
  console.log(`temp:      ${job.tempPath}`);
  console.log(`final:     ${job.savePath}`);

  const started = Date.now();
  let last = "";
  for (;;) {
    const row = await db.download.findUnique({ where: { id: job.id } });
    if (!row) throw new Error("the job row disappeared");
    const line = `${row.status} ${row.downloaded}/${row.size} B (${(row.progress * 100).toFixed(1)}%)`;
    if (line !== last) {
      console.log(`status:    ${line}${row.error ? ` error=${row.error}` : ""}`);
      last = line;
    }
    // "completed" is not the end: the import (probe, match, library row) runs after it, in the same process.
    if (["imported", "error", "paused"].includes(row.status)) break;
    if (row.status === "completed" && Date.now() - started > 5 * 60_000) {
      console.log("status:    still importing after 5 minutes; the file is complete on disk");
      break;
    }
    if (Date.now() - started > 20 * 60_000) throw new Error("the job did not finish in 20 minutes");
    await sleep(1000);
  }

  const row = await db.download.findUnique({ where: { id: job.id } });
  if (!row) throw new Error("the job row disappeared");
  const size = await stat(row.savePath).then((s) => s.size).catch(() => null);
  console.log(`result:    status=${row.status} downloaded=${row.downloaded} size=${row.size}`);
  console.log(`file:      ${row.savePath} ${size === null ? "(missing)" : `(${size} byte(s))`}`);
  if (row.error) console.log(`error:     ${row.error}`);
  const file = await db.mediaFile.findFirst({ where: { path: row.savePath }, include: { title: true, episode: true } }).catch(() => null);
  if (file?.title) {
    console.log(`library:   "${file.title.title}" (${file.title.type}${file.title.year ? `, ${file.title.year}` : ""}) id=${file.title.id}`);
  } else if (file?.episode) {
    console.log(`library:   episode ${file.episode.id} (S${file.episode.season}E${file.episode.number}) of title ${file.episode.titleId}`);
  } else if (file) {
    console.log(`library:   MediaFile ${file.id} status=${file.status} (no title match)`);
  } else {
    console.log("library:   no MediaFile row for that path");
  }
  process.exit(row.status === "imported" ? 0 : 1);
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
