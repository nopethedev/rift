// Compression job state with real FFmpeg/ffprobe: queueing, progress, keep-original, replace, failure and cancellation.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeFile } from "../../shared/probe";
import type { CompressJobStatus, CompressStartRequest } from "../../shared/worker-protocol";
import { CompressJobs } from "./jobs";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
let dir = "";
let source = "";

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "rift-compress-"));
  source = path.join(dir, "source.mkv");
  const r = spawnSync(
    FFMPEG,
    [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "64k", "-shortest", source,
    ],
    { encoding: "utf8" },
  );
  if (r.error) throw new Error(`ffmpeg is needed for this test: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`fixture failed: ${r.stderr}`);
});

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

const req = (over: Partial<CompressStartRequest> = {}): CompressStartRequest => ({
  jobId: `job-${Math.random().toString(36).slice(2)}`,
  downloadId: "dl-1",
  inputPath: source,
  outputPath: path.join(dir, `out-${Math.random().toString(36).slice(2)}.mkv`),
  preset: "480p",
  replace: false,
  ...over,
});

async function waitFor(jobs: CompressJobs, id: string, ms = 30_000): Promise<CompressJobStatus> {
  const end = Date.now() + ms;
  for (;;) {
    const st = jobs.get(id);
    if (st && ["done", "failed", "cancelled"].includes(st.state)) return st;
    if (Date.now() > end) throw new Error(`timeout waiting for ${id}: ${JSON.stringify(st)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe("CompressJobs", () => {
  it("keeps the original by default and writes a readable smaller copy", async () => {
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    const r = req({ preset: "480p" });
    const started = await jobs.start(r);
    expect(started.state).toBe("queued");
    expect(started.downloadId).toBe("dl-1");
    const done = await waitFor(jobs, r.jobId);
    expect(done.state).toBe("done");
    expect(done.progress).toBe(1);
    expect(done.outputPath).toBe(r.outputPath);
    expect(done.replace).toBe(false);
    expect(done.outputSize).toBeGreaterThan(0);
    expect((await fs.stat(source)).isFile()).toBe(true);
    const out = await probeFile(r.outputPath!);
    expect(out.streams.some((s) => s.type === "video" && s.codec === "h264")).toBe(true);
    expect(out.streams.some((s) => s.type === "audio" && s.codec === "aac")).toBe(true);
    expect(out.streams.find((s) => s.type === "video")?.height).toBe(360); // 480p preset never upscales 360p source
    await jobs.stop();
  });

  it("replaces the original only when replace is true", async () => {
    const copy = path.join(dir, "replace-me.mkv");
    await fs.copyFile(source, copy);
    const before = await fs.stat(copy);
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    const r = req({ inputPath: copy, outputPath: copy, preset: "480p", replace: true });
    const done = await waitFor(jobs, (await jobs.start(r)).id);
    expect(done.state).toBe("done");
    expect(done.replace).toBe(true);
    expect(done.outputPath).toBe(copy);
    const after = await fs.stat(copy);
    expect(after.size).toBeGreaterThan(0);
    expect(after.size).not.toBe(before.size);
    const out = await probeFile(copy);
    expect(out.streams.some((s) => s.type === "video")).toBe(true);
    await jobs.stop();
  });

  it("queues a second job behind the first and reports its queue position", async () => {
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    const first = req({ preset: "720p" });
    const second = req({ preset: "480p" });
    await jobs.start(first);
    const queued = await jobs.start(second);
    expect(queued.state).toBe("queued");
    expect(queued.queuePosition).toBe(1);
    const [a, b] = await Promise.all([waitFor(jobs, first.jobId), waitFor(jobs, second.jobId)]);
    expect(a.state).toBe("done");
    expect(b.state).toBe("done");
    await jobs.stop();
  });

  it("cancels a queued job without touching the original", async () => {
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    const first = req({ preset: "720p" });
    const second = req({ preset: "480p" });
    await jobs.start(first);
    await jobs.start(second);
    expect(jobs.cancel(second.jobId)).toBe(true);
    expect(jobs.get(second.jobId)?.state).toBe("cancelled");
    expect(jobs.cancel(second.jobId)).toBe(false);
    const a = await waitFor(jobs, first.jobId);
    expect(a.state).toBe("done");
    await expect(fs.stat(second.outputPath!)).rejects.toThrow();
    await jobs.stop();
  });

  it("fails with a clear error when the input is not readable media", async () => {
    const bad = path.join(dir, "not-media.mkv");
    await fs.writeFile(bad, "not a video");
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    const r = req({ inputPath: bad });
    const done = await waitFor(jobs, (await jobs.start(r)).id);
    expect(done.state).toBe("failed");
    expect(done.error).toBeTruthy();
    await expect(fs.stat(r.outputPath!)).rejects.toThrow();
    await jobs.stop();
  });

  it("rejects a missing input file before queueing", async () => {
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    await expect(jobs.start(req({ inputPath: path.join(dir, "missing.mkv") }))).rejects.toThrow(/not found/);
    await jobs.stop();
  });

  it("fails with a clear error before FFmpeg when the output folder cannot be written", async () => {
    const blocker = path.join(dir, "not-a-folder");
    await fs.writeFile(blocker, "x");
    const jobs = new CompressJobs({ maxConcurrent: 1 });
    const r = req({ outputPath: path.join(blocker, "out.mkv") });
    const done = await waitFor(jobs, (await jobs.start(r)).id);
    expect(done.state).toBe("failed");
    expect(done.error).toMatch(/the worker cannot write to/i);
    expect(done.error).not.toMatch(/FFmpeg exited/);
    await jobs.stop();
  });
});
