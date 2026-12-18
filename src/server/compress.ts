import "server-only";
import { randomUUID } from "node:crypto";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { firstAudio, firstVideo, probeFile } from "@shared/probe";
import type { CompressJobStatus, CompressPreset, CompressStartRequest } from "@shared/worker-protocol";
import { HttpError } from "./api";
import { db } from "./db";
import { importFile } from "./library/importer";
import { isVideoFile, parseMediaFilename } from "./library/filename";
import { workerFetch } from "./transcode";

export type { CompressJobStatus, CompressPreset };

async function call(pathname: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
  let res: Response;
  try {
    res = await workerFetch(`/compress/${pathname}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new HttpError(503, "The Rift worker is unreachable, so compression cannot run.");
  }
  if (!res.ok) {
    const msg = await res.json().then((j: { error?: string }) => j.error).catch(() => undefined);
    throw new HttpError(res.status === 429 || res.status === 404 || res.status === 503 || res.status === 400 ? res.status : 502, msg ?? `Worker error ${res.status}`);
  }
  return res;
}
const json = <T>(r: Response) => r.json() as Promise<T>;

export const compressWorker = {
  start: async (r: CompressStartRequest) =>
    json<CompressJobStatus>(await call("start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r) })),
  job: async (id: string) => json<CompressJobStatus>(await call(`jobs/${encodeURIComponent(id)}`, {}, 10_000)),
  list: async () => json<CompressJobStatus[]>(await call("jobs", {}, 4_000)),
  cancel: async (id: string) => json<{ cancelled: boolean }>(await call(`jobs/${encodeURIComponent(id)}`, { method: "DELETE" }, 10_000)),
};

/** Latest compression job per download row, from the worker's job list. Empty when the worker is unreachable. */
export async function compressJobsByDownload(): Promise<Map<string, CompressJobStatus>> {
  let jobs: CompressJobStatus[] = [];
  try {
    jobs = await compressWorker.list();
  } catch {
    return new Map();
  }
  const map = new Map<string, CompressJobStatus>();
  for (const job of jobs) {
    if (!job.downloadId) continue;
    const prev = map.get(job.downloadId);
    if (!prev || job.startedAt >= prev.startedAt) map.set(job.downloadId, job);
  }
  return map;
}

const g = globalThis as unknown as {
  __riftCompressFinalized?: Set<string>;
  __riftCompressFinalizing?: Set<string>;
};
const finalized = (g.__riftCompressFinalized ??= new Set());
const finalizing = (g.__riftCompressFinalizing ??= new Set());

/**
 * Apply a finished compression job to the database: replace updates the row and the library probe, keep imports the new
 * copy into the library. Idempotent per job id, so the downloads poll can call it safely.
 */
export async function finalizeCompressJob(job: CompressJobStatus): Promise<void> {
  if (job.state !== "done" || !job.downloadId || finalized.has(job.id) || finalizing.has(job.id)) return;
  finalizing.add(job.id);
  try {
    const row = await db.download.findUnique({ where: { id: job.downloadId } });
    if (!row) return;
    const size = job.outputSize ?? (await stat(job.outputPath).catch(() => null))?.size ?? 0;
    if (job.replace) {
      let files: { index: number; path: string; size: number; progress?: number; selected?: boolean }[] = [];
      try {
        files = JSON.parse(row.files ?? "[]");
      } catch {
        /* ignore */
      }
      const base = path.dirname(row.savePath);
      const updatedFiles = files.map((f) => (path.resolve(base, f.path) === path.resolve(job.inputPath) ? { ...f, size } : f));
      await db.download.update({
        where: { id: row.id },
        data: { size: BigInt(size), downloaded: BigInt(size), files: JSON.stringify(updatedFiles) },
      });
      const probe = await probeFile(job.inputPath).catch(() => null);
      if (probe) {
        const v = firstVideo(probe);
        const a = firstAudio(probe);
        await db.mediaFile.updateMany({
          where: { path: job.inputPath },
          data: {
            size: BigInt(size),
            container: probe.container,
            durationSec: probe.durationSec || null,
            videoCodec: v?.codec ?? null,
            audioCodec: a?.codec ?? null,
            width: v?.width ?? null,
            height: v?.height ?? null,
            bitrate: probe.bitrate ? Math.round(probe.bitrate) : null,
            probe: JSON.stringify(probe),
          },
        });
      }
    } else {
      let hint: { tmdbId: number; mediaType: "movie" | "tv"; season?: number; episode?: number } | undefined;
      if (row.tmdbId && row.mediaType === "movie") hint = { tmdbId: row.tmdbId, mediaType: "movie" };
      else if (row.tmdbId && row.mediaType === "tv") {
        const p = parseMediaFilename(path.basename(job.outputPath));
        hint = {
          tmdbId: row.tmdbId,
          mediaType: "tv",
          season: row.season ?? (p.kind === "episode" ? p.season : undefined),
          episode: p.kind === "episode" ? p.episode : undefined,
        };
      }
      await importFile(job.outputPath, { source: "torrent", hint }).catch((e) => {
        console.error(`[compress] could not import ${job.outputPath}: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    finalized.add(job.id);
  } finally {
    finalizing.delete(job.id);
  }
}

function videoFileFor(row: { savePath: string; files: string | null }): string {
  let files: { path: string }[] = [];
  try {
    files = JSON.parse(row.files ?? "[]");
  } catch {
    /* ignore */
  }
  const base = path.dirname(row.savePath);
  for (const f of files) {
    if (!isVideoFile(f.path)) continue;
    const abs = path.resolve(base, f.path);
    if (!abs.startsWith(path.resolve(base) + path.sep)) continue;
    return abs;
  }
  if (row.savePath && isVideoFile(row.savePath)) return path.resolve(row.savePath);
  throw new HttpError(400, "This download has no finished video file to compress");
}

async function uniqueOutputPath(inputPath: string, preset: CompressPreset): Promise<string> {
  const dir = path.dirname(inputPath);
  const parsed = path.parse(inputPath);
  const stem = `${parsed.name}.compressed-${preset}`;
  for (let n = 1; n < 1000; n++) {
    const candidate = path.join(dir, `${stem}${n === 1 ? "" : `-${n}`}.mkv`);
    try {
      await access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new HttpError(500, "Could not find a free name for the compressed file");
}

export async function startCompressForDownload(downloadId: string, preset: CompressPreset, replace: boolean): Promise<CompressJobStatus> {
  const row = await db.download.findUnique({ where: { id: downloadId } });
  if (!row) throw new HttpError(404, "Download not found");
  const finished = row.progress >= 1 || ["completed", "imported", "seeding"].includes(row.status);
  if (!finished) throw new HttpError(400, "Only completed downloads can be compressed");
  const inputPath = videoFileFor(row);
  const st = await stat(inputPath).catch(() => null);
  if (!st?.isFile()) throw new HttpError(404, "The downloaded file is not on disk");
  const jobs = await compressWorker.list().catch(() => [] as CompressJobStatus[]);
  if (jobs.some((j) => j.downloadId === downloadId && (j.state === "queued" || j.state === "running"))) {
    throw new HttpError(409, "A compression job is already running for this download");
  }
  const outputPath = replace ? inputPath : await uniqueOutputPath(inputPath, preset);
  const jobId = `cmp-${downloadId}-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  return compressWorker.start({ jobId, downloadId, inputPath, outputPath, preset, replace });
}

export async function cancelCompressForDownload(downloadId: string): Promise<{ cancelled: boolean }> {
  const jobs = await compressWorker.list().catch(() => [] as CompressJobStatus[]);
  const active = jobs
    .filter((j) => j.downloadId === downloadId && (j.state === "queued" || j.state === "running"))
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  if (!active) return { cancelled: false };
  return compressWorker.cancel(active.id);
}
