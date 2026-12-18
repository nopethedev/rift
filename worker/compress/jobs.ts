// Compression jobs: one FFmpeg re-encode per job, a bounded queue, progress from `-progress pipe:1`, and a final
// ffprobe check before the output replaces the original or is moved to its final path.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { probeFile } from "../../shared/probe";
import type { CompressJobState, CompressJobStatus, CompressPreset, CompressStartRequest } from "../../shared/worker-protocol";
import { buildCompressArgs, isCompressPreset, targetHeightFor } from "./presets";

export interface CompressJobsOptions {
  ffmpegPath?: string;
  maxConcurrent?: number;
  retentionMs?: number;
}

class Job {
  state: CompressJobState = "queued";
  progress = 0;
  sourceHeight?: number;
  targetHeight?: number;
  durationSec?: number;
  processedSec?: number;
  speed?: number;
  fps?: number;
  error?: string;
  startedAt = Date.now();
  finishedAt?: number;
  outputSize?: number;
  proc?: ChildProcess;
  tempPath?: string;
  cancelled = false;
  stderrTail = "";
  constructor(public id: string, public req: CompressStartRequest) {}
}

const lastLines = (text: string, n = 3) =>
  text
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-n)
    .join(" | ");

/** Check that the worker can write next to the output before FFmpeg starts, with a clear error when the media mount is read-only. */
async function assertWritableDir(dir: string): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.rift-write-check-${process.pid}-${Date.now()}`);
    await fs.writeFile(probe, "");
    await fs.rm(probe, { force: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    const detail = e instanceof Error ? e.message : String(e);
    if (code === "EROFS") {
      throw new Error(
        `The worker cannot write to "${dir}": the media folder is read-only. Mount it read-write in the worker service (remove ":ro" from the /media volume in docker-compose.yml) and recreate the worker.`,
      );
    }
    throw new Error(`The worker cannot write to "${dir}": ${detail}`);
  }
}

export class CompressJobs {
  private jobs = new Map<string, Job>();
  private queue: Job[] = [];
  private running = 0;
  private timer?: NodeJS.Timeout;
  private readonly o: Required<Omit<CompressJobsOptions, "ffmpegPath">> & Pick<CompressJobsOptions, "ffmpegPath">;

  constructor(o: CompressJobsOptions = {}) {
    this.o = { maxConcurrent: 1, retentionMs: 30 * 60_000, ...o };
    this.timer = setInterval(() => this.purge(), 60_000);
    this.timer.unref();
  }

  private ffmpeg = () => this.o.ffmpegPath || process.env.FFMPEG_PATH || "ffmpeg";

  async start(req: CompressStartRequest): Promise<CompressJobStatus> {
    if (!isCompressPreset(req.preset)) throw new Error("Unknown compression preset");
    const existing = this.jobs.get(req.jobId);
    if (existing) return this.status(existing);
    const st = await fs.stat(req.inputPath).catch(() => null);
    if (!st?.isFile()) throw new Error("The media file was not found on the worker (is the media folder mounted at the same path?)");
    const normalized: CompressStartRequest = {
      ...req,
      inputPath: path.normalize(req.inputPath),
      outputPath: req.replace ? path.normalize(req.inputPath) : req.outputPath ? path.normalize(req.outputPath) : undefined,
    };
    if (!normalized.replace) {
      if (!normalized.outputPath || !path.isAbsolute(normalized.outputPath)) throw new Error("outputPath must be an absolute path when replace is false");
      if (path.resolve(normalized.outputPath) === path.resolve(normalized.inputPath)) {
        throw new Error("outputPath must differ from inputPath unless replace is true");
      }
    }
    const job = new Job(req.jobId, normalized);
    this.jobs.set(req.jobId, job);
    this.queue.push(job);
    queueMicrotask(() => this.pump());
    return this.status(job);
  }

  get(id: string): CompressJobStatus | null {
    const j = this.jobs.get(id);
    return j ? this.status(j) : null;
  }

  list(): CompressJobStatus[] {
    return [...this.jobs.values()].map((j) => this.status(j));
  }

  /** Jobs waiting or working. */
  load() {
    return { running: this.running, queued: this.queue.length };
  }

  cancel(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j || ["done", "failed", "cancelled"].includes(j.state)) return false;
    j.cancelled = true;
    j.state = "cancelled";
    j.finishedAt = Date.now();
    j.proc?.kill("SIGKILL");
    this.queue = this.queue.filter((x) => x !== j);
    if (j.tempPath) void fs.rm(j.tempPath, { force: true }).catch(() => {});
    return true;
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    for (const j of this.jobs.values()) this.cancel(j.id);
  }

  private status(j: Job): CompressJobStatus {
    return {
      id: j.id,
      downloadId: j.req.downloadId,
      state: j.state,
      progress: j.state === "done" ? 1 : j.progress,
      preset: j.req.preset,
      inputPath: j.req.inputPath,
      outputPath: j.req.outputPath ?? j.req.inputPath,
      replace: j.req.replace,
      sourceHeight: j.sourceHeight,
      targetHeight: j.targetHeight,
      durationSec: j.durationSec,
      processedSec: j.processedSec,
      speed: j.speed,
      fps: j.fps,
      queuePosition: j.state === "queued" ? this.queue.indexOf(j) + 1 : undefined,
      error: j.error,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      outputSize: j.outputSize,
    };
  }

  private purge() {
    const cutoff = Date.now() - this.o.retentionMs;
    for (const [id, j] of this.jobs) if (j.finishedAt && j.finishedAt < cutoff) this.jobs.delete(id);
  }

  private pump() {
    while (this.running < this.o.maxConcurrent && this.queue.length) {
      const j = this.queue.shift()!;
      if (j.cancelled) continue;
      this.running++;
      void this.run(j).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private onProgressLine(j: Job, line: string) {
    const eq = line.indexOf("=");
    if (eq < 0) return;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "out_time_us" || key === "out_time_ms") {
      const us = Number(value);
      if (Number.isFinite(us) && us >= 0) {
        j.processedSec = us / 1_000_000;
        if (j.durationSec && j.durationSec > 0) j.progress = Math.min(0.999, j.processedSec / j.durationSec);
      }
    } else if (key === "speed") {
      const n = Number(value.replace(/x$/i, ""));
      if (Number.isFinite(n) && n > 0) j.speed = n;
    } else if (key === "fps") {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) j.fps = n;
    } else if (key === "progress" && value === "end") {
      j.progress = 0.999;
    }
  }

  private async run(j: Job) {
    try {
      const probe = await probeFile(j.req.inputPath);
      const video = probe.streams.find((s) => s.type === "video");
      if (!video) throw new Error("The file has no video stream");
      const sourceHeight = video.height ?? 0;
      if (!sourceHeight) throw new Error("The video height could not be read");
      const hasAudio = probe.streams.some((s) => s.type === "audio");
      j.durationSec = probe.durationSec || undefined;
      j.sourceHeight = sourceHeight;
      j.targetHeight = targetHeightFor(j.req.preset, sourceHeight);
      j.state = "running";

      const outputPath = j.req.outputPath ?? j.req.inputPath;
      await assertWritableDir(path.dirname(outputPath));
      const temp = `${outputPath}.compress-${j.id}.tmp.mkv`;
      j.tempPath = temp;
      await fs.rm(temp, { force: true }).catch(() => {});
      const args = buildCompressArgs({
        inputPath: j.req.inputPath,
        outputPath: temp,
        preset: j.req.preset,
        sourceHeight,
        hasAudio,
      });
      const proc = spawn(this.ffmpeg(), args, { stdio: ["ignore", "pipe", "pipe"] });
      j.proc = proc;
      let stdoutBuf = "";
      proc.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) this.onProgressLine(j, line);
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        j.stderrTail = (j.stderrTail + chunk.toString("utf8")).slice(-4000);
      });
      const code = await new Promise<number | null>((resolve) => {
        proc.once("error", (e) => {
          j.stderrTail += `\n${e.message}`;
          resolve(-1);
        });
        proc.once("close", (c) => resolve(c));
      });
      j.proc = undefined;
      if (j.cancelled) return;
      if (code !== 0) throw new Error(`FFmpeg exited with code ${code}${j.stderrTail.trim() ? `: ${lastLines(j.stderrTail)}` : ""}`);

      const outStat = await fs.stat(temp).catch(() => null);
      if (!outStat?.isFile() || outStat.size === 0) throw new Error("FFmpeg wrote no output file");
      const outProbe = await probeFile(temp);
      if (!outProbe.streams.some((s) => s.type === "video")) throw new Error("The compressed file has no readable video stream");

      await fs.rename(temp, j.req.replace ? j.req.inputPath : outputPath);
      j.outputSize = outStat.size;
      j.progress = 1;
      j.state = "done";
      j.finishedAt = Date.now();
    } catch (e) {
      if (j.cancelled) return;
      j.state = "failed";
      j.error = e instanceof Error ? e.message : String(e);
      j.finishedAt = Date.now();
      if (j.tempPath) await fs.rm(j.tempPath, { force: true }).catch(() => {});
    }
  }
}
