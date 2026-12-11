/**
 * Host-download jobs: ffmpeg copies the resolved stream into the download folder and writes a normal `Download` row, so the
 * existing library importer picks the file up (TMDB match, subtitles, scanning) exactly like a finished torrent.
 *
 * Rows use a synthetic info hash `web:<sha1>` (the column is unique and non-null in the schema). They are not torrents:
 * `src/app/api/admin/downloads/[id]` routes their actions here.
 */
import "server-only";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { db } from "@/server/db";
import { getSettings } from "@/server/settings";
import { freeBytes, formatBytes } from "@/server/torrents/storage";
import { safePathSegment } from "@/server/torrents/metainfo";
import { importDownload } from "@/server/library/importer";
import { ffmpegHeaderBlock } from "./media";
import { resolveHostUrl, type ResolveResult } from "./resolve";
import { adapterForSourceName, mapSourceServers, type SourceServerView } from "./hosts";
import { primesrcProvider } from "./sources";
import type { SourceQuery } from "./sources/types";
import { WebdlError, type ResolvedStream } from "./types";

export const WEB_HASH_PREFIX = "web:";
/** Stored in `Download.magnet` for host rows: the page URL, so a paused job can be resolved again. */
export const PAGE_PREFIX = "webdl:";
export const isHostDownload = (infoHash: string | null | undefined): boolean => !!infoHash?.startsWith(WEB_HASH_PREFIX);

const RESOLUTION_TTL = 15 * 60_000;
const MIN_FREE_BYTES = 256 * 1024 * 1024;
const PROGRESS_EVERY = 2_000;

interface SavedResolution {
  at: number;
  stream: ResolvedStream;
  title?: string;
}

interface Job {
  id: string;
  proc: ChildProcessByStdio<null, Readable, Readable>;
  part: string;
  final: string;
  durationSec?: number;
  lastPersist: number;
  stderr: string;
  stopping?: "paused" | "error" | "cancelled";
}

const g = globalThis as unknown as {
  __riftWebdl?: { resolutions: Map<string, SavedResolution>; jobs: Map<string, Job> };
};
const state = (g.__riftWebdl ??= { resolutions: new Map(), jobs: new Map() });

const ffmpegBin = () => process.env.FFMPEG_PATH || "ffmpeg";
const maxJobs = () => Math.max(1, Number(process.env.WEB_DL_MAX_JOBS) || 1);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface HostResolutionView {
  resolutionId: string;
  host: string;
  pageUrl: string;
  kind: ResolvedStream["kind"];
  url: string;
  variants: { url: string; resolution?: string; bandwidth?: number }[];
  /** Header names that will be replayed; values stay on the server. */
  headerNames: string[];
  hasCookies: boolean;
  durationSec?: number;
  live: boolean;
  notes: string[];
  challenge: string;
  title: string;
}

function view(resolutionId: string, r: ResolveResult): HostResolutionView {
  const s = r.stream;
  return {
    resolutionId,
    host: s.host,
    pageUrl: s.pageUrl,
    kind: s.kind,
    url: s.url,
    variants: s.variants.map((v) => ({ url: v.url, resolution: v.resolution, bandwidth: v.bandwidth })),
    headerNames: Object.keys(s.headers),
    hasCookies: "Cookie" in s.headers,
    durationSec: s.durationSec,
    live: !!s.live,
    notes: s.notes,
    challenge: r.capture.challenge ?? "unknown",
    title: r.capture.title,
  };
}

/** Resolve a watch URL and keep the result (with its cookies) server-side for the follow-up "start" call. */
export async function resolveForAdmin(rawUrl: string): Promise<HostResolutionView> {
  const r = await resolveHostUrl(rawUrl);
  const id = randomUUID();
  state.resolutions.set(id, { at: Date.now(), stream: r.stream, title: r.capture.title });
  // drop expired entries
  for (const [k, v] of state.resolutions) if (Date.now() - v.at > RESOLUTION_TTL) state.resolutions.delete(k);
  return view(id, r);
}

export interface FromIdInput extends SourceQuery {
  /** Adapter id or a server name from the source ("voe", "Filemoon"). When set, the server is resolved straight away. */
  host?: string;
}

export interface FromIdResult {
  source: string;
  /** Every server the source listed, with the adapter that would handle it (null = unsupported). */
  servers: SourceServerView[];
  /** Names the source listed that no adapter handles. The rest is still usable. */
  skipped: { name: string; key: string }[];
  /** Present when `host` was given and that server resolved. */
  resolution?: HostResolutionView;
}

const normalise = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Look a title up by id (TMDb or IMDb) instead of a pasted URL: ask the source for its servers, then, when the operator
 * picked a host, turn that server's key into the host page and resolve it with the normal engine. The page-URL path stays
 * as it is; this only finds the page.
 */
export async function fromIdForAdmin(input: FromIdInput): Promise<FromIdResult> {
  const servers = await primesrcProvider.lookup(input);
  const views = mapSourceServers(servers);
  const skipped = views.filter((v) => !v.adapter).map((v) => ({ name: v.name, key: v.key }));
  const result: FromIdResult = { source: primesrcProvider.id, servers: views, skipped };
  if (!input.host) return result;

  const hostInput = input.host;
  const wanted = normalise(hostInput);
  const choice = views.find((v) => v.adapter && (v.adapter === wanted || normalise(v.name) === wanted || normalise(v.name).includes(wanted)));
  if (!choice) {
    const names = views.map((v) => v.name).join(", ") || "none";
    throw new WebdlError(`The source has no server for "${hostInput}". It listed: ${names}.`, 404, "source-no-host");
  }

  const link = await primesrcProvider.link(choice.key);
  const r = await resolveHostUrl(link.link);
  const id = randomUUID();
  state.resolutions.set(id, { at: Date.now(), stream: r.stream, title: r.capture.title });
  for (const [k, v] of state.resolutions) if (Date.now() - v.at > RESOLUTION_TTL) state.resolutions.delete(k);
  result.resolution = view(id, r);
  return result;
}

export interface StartHostInput {
  resolutionId?: string;
  url?: string;
  /** Title text for the folder name (from TMDB in the wizard). */
  name?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv";
  season?: number;
  createdBy?: string;
}

export interface HostDownloadView {
  id: string;
  name: string;
  status: string;
  savePath: string;
}

export async function startHostDownload(input: StartHostInput): Promise<HostDownloadView> {
  let saved = input.resolutionId ? state.resolutions.get(input.resolutionId) : undefined;
  if (saved && Date.now() - saved.at > RESOLUTION_TTL) saved = undefined;
  let stream: ResolvedStream;
  if (saved) {
    stream = saved.stream;
    state.resolutions.delete(input.resolutionId!);
  } else if (input.url) {
    const r = await resolveHostUrl(input.url);
    stream = r.stream;
    saved = { at: Date.now(), stream, title: r.capture.title };
  } else {
    throw new WebdlError("Resolve the link first (the saved resolution expired).", 400, "no-resolution");
  }
  if (stream.live) throw new WebdlError("This is a live playlist; live streams are not supported.", 400, "live");

  if (state.jobs.size >= maxJobs()) {
    throw new WebdlError(
      `Another host download is running (limit ${maxJobs()}). Wait for it to finish or raise WEB_DL_MAX_JOBS.`,
      429,
      "busy",
    );
  }

  const s = await getSettings();
  const baseName = safePathSegment(input.name?.trim() || saved?.title || `host-${stream.host}`).slice(0, 120);
  const dir = path.join(s.downloadDir, baseName);
  const final = path.join(dir, `${baseName}.mkv`);
  const part = `${final}.part`;
  const free = await freeBytes(s.downloadDir);
  if (free !== null && free < MIN_FREE_BYTES) {
    throw new WebdlError(`Not enough free disk space (${formatBytes(free)} free).`, 507, "storage");
  }
  await mkdir(dir, { recursive: true });

  const infoHash = WEB_HASH_PREFIX + createHash("sha1").update(stream.url).digest("hex").slice(0, 40);
  const files = JSON.stringify([{ index: 0, path: `${baseName}.mkv`, size: 0, progress: 0 }]);
  const existing = await db.download.findUnique({ where: { infoHash } });
  const data = {
    name: baseName,
    // Not a magnet: for host rows this column keeps the page URL so a resume can open it again (`webdl:<url>`).
    magnet: `${PAGE_PREFIX}${stream.pageUrl}`,
    torrentPath: null,
    status: "downloading",
    size: BigInt(0),
    downloaded: BigInt(0),
    progress: 0,
    savePath: final,
    selectedFiles: null,
    files,
    error: null,
    tmdbId: input.tmdbId ?? null,
    mediaType: input.mediaType ?? null,
    season: input.season ?? null,
    completedAt: null,
    importedAt: null,
  };
  const row = existing
    ? await db.download.update({ where: { id: existing.id }, data })
    : await db.download.create({ data: { ...data, infoHash, createdBy: input.createdBy ?? null } });

  spawnFfmpeg(row.id, stream, part, final, baseName);
  return { id: row.id, name: baseName, status: "downloading", savePath: final };
}

function spawnFfmpeg(id: string, stream: ResolvedStream, part: string, final: string, name: string): void {
  const args = ["-y", "-nostdin", "-loglevel", "error", "-progress", "pipe:1"];
  const ua = stream.headers["User-Agent"] ?? stream.headers["user-agent"];
  const block = ffmpegHeaderBlock(stream.headers);
  if (ua) args.push("-user_agent", ua);
  if (block) args.push("-headers", block);
  args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
  args.push("-i", stream.url, "-c", "copy", "-f", "matroska", part);

  const proc = spawn(ffmpegBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
  const job: Job = { id, proc, part, final, durationSec: stream.durationSec, lastPersist: 0, stderr: "" };
  state.jobs.set(id, job);
  if (!stream.durationSec) {
    console.log(`[webdl] ${name}: duration unknown, progress stays at 0 until the copy finishes`);
  }

  const persist = async (patch: Record<string, unknown>) => {
    job.lastPersist = Date.now();
    await db.download.update({ where: { id }, data: patch }).catch(() => {});
  };

  let buffer = "";
  proc.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    let seconds: number | null = null;
    for (const line of lines) {
      const m = /^out_time_us=(\d+)/.exec(line.trim()) ?? /^out_time_ms=(\d+)/.exec(line.trim());
      if (m) seconds = Number(m[1]) / 1_000_000;
    }
    if (seconds === null || !job.durationSec) return;
    if (Date.now() - job.lastPersist < PROGRESS_EVERY) return;
    const progress = Math.max(0, Math.min(0.999, seconds / job.durationSec));
    void persist({ progress, downloaded: BigInt(0) });
  });
  proc.stderr.on("data", (chunk: Buffer) => {
    job.stderr = (job.stderr + chunk.toString("utf8")).slice(-2000);
  });

  proc.once("error", (e: NodeJS.ErrnoException) => {
    const msg = e.code === "ENOENT" ? `ffmpeg is not installed (tried "${ffmpegBin()}")` : e.message;
    state.jobs.delete(id);
    void persist({ status: "error", error: msg });
  });

  proc.once("close", (code) => {
    state.jobs.delete(id);
    void (async () => {
      if (job.stopping === "cancelled") return;
      if (job.stopping === "paused") {
        await rm(part, { force: true }).catch(() => {});
        await persist({ status: "paused", error: null });
        return;
      }
      if (code !== 0) {
        await rm(part, { force: true }).catch(() => {});
        const tail = job.stderr.trim().split("\n").slice(-2).join(" ");
        await persist({ status: "error", error: `ffmpeg exited with code ${code}: ${tail || "no output"}` });
        return;
      }
      try {
        await rename(part, final);
        const st = await stat(final);
        await persist({
          status: "completed",
          progress: 1,
          size: BigInt(st.size),
          downloaded: BigInt(st.size),
          files: JSON.stringify([{ index: 0, path: path.basename(final), size: st.size, progress: 1 }]),
          completedAt: new Date(),
          error: null,
        });
        await importDownload(id);
        await db.download.update({ where: { id }, data: { status: "imported", importedAt: new Date() } }).catch(() => {});
      } catch (e) {
        await persist({ status: "error", error: `Saved the file but the import failed: ${errMsg(e)}` });
      }
    })();
  });
}

/** Pause = stop ffmpeg and throw the partial file away (HLS restarts from the beginning on resume). */
export async function pauseHostDownload(id: string): Promise<void> {
  const job = state.jobs.get(id);
  if (job) {
    job.stopping = "paused";
    job.proc.kill("SIGKILL");
    return;
  }
  const row = await db.download.findUnique({ where: { id } });
  if (!row) throw new WebdlError("Download not found", 404);
  if (row.status === "downloading" || row.status === "queued" || row.status === "metadata") {
    await db.download.update({ where: { id }, data: { status: "paused" } });
  }
}

/** Resume = resolve the page again and start a fresh copy (the partial file is deleted on pause). */
export async function resumeHostDownload(id: string): Promise<void> {
  const row = await db.download.findUnique({ where: { id } });
  if (!row) throw new WebdlError("Download not found", 404);
  if (state.jobs.has(id)) return;
  if (row.status === "completed" || row.status === "imported") throw new WebdlError("The download is already complete", 409);
  if (state.jobs.size >= maxJobs()) throw new WebdlError(`Another host download is running (limit ${maxJobs()}).`, 429, "busy");
  const pageUrl = row.magnet?.startsWith(PAGE_PREFIX) ? row.magnet.slice(PAGE_PREFIX.length) : null;
  if (!pageUrl) throw new WebdlError("This download has no saved source page; add the link again.", 409, "no-source");
  await db.download.update({ where: { id }, data: { status: "metadata", error: null, progress: 0, downloaded: BigInt(0) } });
  try {
    const { stream } = await resolveHostUrl(pageUrl);
    if (stream.live) throw new WebdlError("This is a live playlist; live streams are not supported.", 400, "live");
    spawnFfmpeg(id, stream, `${row.savePath}.part`, row.savePath, row.name);
    await db.download.update({ where: { id }, data: { status: "downloading" } });
  } catch (e) {
    await db.download.update({ where: { id }, data: { status: "error", error: errMsg(e) } }).catch(() => {});
    throw e;
  }
}

export async function cancelHostDownload(id: string, opts: { deleteFiles: boolean }): Promise<void> {
  const job = state.jobs.get(id);
  if (job) {
    job.stopping = "cancelled";
    job.proc.kill("SIGKILL");
  }
  const row = await db.download.findUnique({ where: { id } });
  if (!row) return;
  if (opts.deleteFiles) {
    await rm(row.savePath, { force: true }).catch(() => {});
    await rm(`${row.savePath}.part`, { force: true }).catch(() => {});
    await db.mediaFile.updateMany({ where: { path: row.savePath }, data: { status: "missing" } }).catch(() => {});
  }
  await db.download.delete({ where: { id } }).catch(() => {});
}

/** Find a running host job for the id (used by the admin API to answer "is it still going?"). */
export const isHostJobRunning = (id: string): boolean => state.jobs.has(id);

/** Stop every host job (process shutdown). */
export async function shutdownHostDownloads(): Promise<void> {
  for (const job of state.jobs.values()) {
    job.stopping = "paused";
    job.proc.kill("SIGKILL");
  }
  state.jobs.clear();
}
