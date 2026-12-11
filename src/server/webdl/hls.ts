/**
 * HLS VOD through the same durable transfer as a plain file: the media playlist is read, every segment is downloaded with
 * the captured headers (and resumed inside its own offset), the segments are joined in playlist order and FFmpeg remuxes
 * the result without re-encoding. A live playlist is not handled here: the caller keeps the FFmpeg copy for that.
 *
 * A changed playlist (different segment count or #EXT-X-MEDIA-SEQUENCE) restarts the job from zero, because its segments no
 * longer line up. Cancel and failure delete every segment and the state file.
 */
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { isMasterPlaylist, parseMasterPlaylist, parseMediaPlaylist } from "./media";
import { redactedHeaders, removeState, stateFileFor, writeState, type TransferState } from "./resume";
import { resolveConnections } from "./transfer";
import { WebdlError } from "./types";

export interface HlsRequestLog {
  url: string;
  status: number;
  range?: string;
  wrote: number;
}

export interface HlsResult {
  bytes: number;
  segments: number;
  /** false = the joined MPEG-TS file was kept because FFmpeg could not remux it. */
  remuxed: boolean;
  notes: string[];
  requests: HlsRequestLog[];
}

export interface HlsOptions {
  url: string;
  headers: Record<string, string>;
  /** Temp file the joined playlist goes to (the manager's `<job>.part`). */
  temp: string;
  /** The container the manager uses (`.mkv`). */
  final: string;
  pageUrl?: string;
  connections?: number;
  retries?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (state: { bytes: number; segments: number; done: number; total: number }) => void;
  statePath?: string;
  resume?: TransferState;
  /** Remux the joined file into `final`. Tests pass a fake; the default runs FFmpeg `-c copy`. */
  remux?: (joined: string, final: string) => Promise<boolean>;
}

const SEG_FILE = (temp: string, index: number) => `${temp.replace(/\.part$/, "")}.seg.${index}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sizeOf = async (file: string) => {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
};

async function fetchText(url: string, headers: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const res = await fetchImpl(url, { headers, redirect: "follow", signal });
  const text = await res.text();
  return { status: res.status, ok: res.ok, url: res.url || url, text };
}

/** One playlist level: a master is followed once to its first variant, which must be a media playlist. */
async function readPlaylist(url: string, headers: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal) {
  let res = await fetchText(url, headers, fetchImpl, signal);
  if (!res.ok) throw new WebdlError(`The playlist answered HTTP ${res.status}.`, 502, "hls-playlist");
  if (isMasterPlaylist(res.text)) {
    const variant = parseMasterPlaylist(res.text, res.url)[0];
    if (!variant) throw new WebdlError("The master playlist has no variant.", 502, "hls-playlist");
    res = await fetchText(variant.url, headers, fetchImpl, signal);
    if (!res.ok) throw new WebdlError(`The variant playlist answered HTTP ${res.status}.`, 502, "hls-playlist");
  }
  const media = parseMediaPlaylist(res.text, res.url);
  if (!media.segments.length) throw new WebdlError("The playlist lists no segments.", 502, "hls-playlist");
  return media;
}

/** FFmpeg remux, no re-encode. Returns false instead of throwing: a broken remux must not lose the download. */
export function remuxWithFfmpeg(joined: string, final: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(process.env.FFMPEG_PATH || "ffmpeg", ["-y", "-nostdin", "-loglevel", "error", "-i", joined, "-c", "copy", final], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-1500)));
    proc.once("error", () => resolve(false));
    proc.once("close", (code) => {
      if (code === 0) return resolve(true);
      console.log(`[webdl] remux failed (ffmpeg exit ${code}): ${stderr.trim().split("\n").slice(-2).join(" ")}`);
      resolve(false);
    });
  });
}

/** Bytes of every segment, joined in playlist order into `opts.temp`. */
async function joinSegments(temp: string, count: number): Promise<number> {
  const out = createWriteStream(temp, { flags: "w" });
  let written = 0;
  try {
    for (let i = 0; i < count; i++) {
      for await (const chunk of createReadStream(SEG_FILE(temp, i))) {
        written += (chunk as Buffer).length;
        if (!out.write(chunk)) await once(out, "drain");
      }
    }
  } catch (e) {
    out.destroy();
    throw e;
  }
  await new Promise<void>((resolve) => out.end(() => resolve()));
  return written;
}

/** Delete every `<job>.seg.*` file next to `temp` (used by cancel, which does not know the segment count). */
export async function cleanHlsTemp(temp: string): Promise<void> {
  const dir = path.dirname(temp);
  const prefix = `${path.basename(temp).replace(/\.part$/, "")}.seg.`;
  try {
    for (const name of await readdir(dir)) {
      if (name.startsWith(prefix)) await rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  } catch {
    // no temp folder yet
  }
}

async function cleanSegments(temp: string, count: number): Promise<void> {
  for (let i = 0; i < Math.max(count, 1); i++) await rm(SEG_FILE(temp, i), { force: true }).catch(() => {});
  await rm(temp, { force: true }).catch(() => {});
}

export async function downloadHls(opts: HlsOptions): Promise<HlsResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = Math.max(0, opts.retries ?? 3);
  const connections = resolveConnections(opts.connections);
  const stateFile = opts.statePath ?? stateFileFor(opts.temp);
  const jobId = path.basename(opts.temp).replace(/\.part$/, "");
  const notes: string[] = [];
  const requests: HlsRequestLog[] = [];
  const controller = new AbortController();
  const abortAll = () => controller.abort();
  opts.signal?.addEventListener("abort", abortAll, { once: true });
  const cancelled = () => opts.signal?.aborted || controller.signal.aborted;

  await mkdir(path.dirname(opts.temp), { recursive: true });

  let count = 0;
  let segmentUrls: string[] = [];
  let state: TransferState | null = null;
  let written: number[] = [];
  let lastStateAt = 0;
  const saveState = async (status?: TransferState["status"], force = false) => {
    if (!state) return;
    if (!force && Date.now() - lastStateAt < 1_000) return;
    lastStateAt = Date.now();
    if (written.length) state.segments = [...written];
    if (status) state.status = status;
    await writeState(stateFile, state).catch(() => {});
  };

  try {
    const media = await readPlaylist(opts.url, opts.headers, doFetch, controller.signal);
    if (!media.hasEndlist) throw new WebdlError("The playlist has no #EXT-X-ENDLIST: a live stream.", 400, "hls-live");
    count = media.segments.length;
    segmentUrls = media.segments.map((s) => s.url);
    const signature = `${count}:${media.mediaSequence}`;
    notes.push(`${count} segment(s) from a VOD playlist (media sequence ${media.mediaSequence})`);

    if (opts.resume && (opts.resume.signature ?? "") !== signature) {
      notes.push(`the playlist changed (${opts.resume.signature ?? "unknown"} -> ${signature}): restarting from zero`);
      console.log(`[webdl] ${jobId}: the playlist changed (${opts.resume.signature ?? "unknown"} -> ${signature}): restarting from zero`);
      await cleanSegments(opts.temp, Math.max(count, opts.resume.segments.length));
      await removeState(stateFile);
    }

    written = [];
    for (let i = 0; i < count; i++) written.push(await sizeOf(SEG_FILE(opts.temp, i)));
    state = {
      version: 1,
      jobId,
      kind: "hls",
      signature,
      pageUrl: opts.pageUrl,
      url: opts.url,
      total: 0,
      connections,
      segments: [...written],
      temp: opts.temp,
      final: opts.final,
      headers: redactedHeaders(opts.headers),
      status: "running",
      createdAt: opts.resume?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveState("running", true);

    if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
    let next = 0;
    let done = 0;
    const totalBytes = () => written.reduce((a, b) => a + b, 0);
    const runOne = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= count) return;
        await fetchSegment(index);
        done++;
        opts.onProgress?.({ bytes: totalBytes(), segments: count, done, total: count });
        await saveState();
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(connections, count) }, () => runOne()).map((p) =>
        p.catch((e) => {
          controller.abort();
          throw e;
        }),
      ),
    );

    const bytes = await joinSegments(opts.temp, count);
    opts.onProgress?.({ bytes, segments: count, done: count, total: count });
    const remuxed = await (opts.remux ?? remuxWithFfmpeg)(opts.temp, opts.final);
    if (!remuxed) {
      notes.push("ffmpeg could not remux the joined file; the MPEG-TS file was kept");
      await rm(opts.final, { force: true });
      await rename(opts.temp, opts.final);
    } else {
      await rm(opts.temp, { force: true }).catch(() => {});
    }
    await cleanSegments(opts.temp, count);
    await removeState(stateFile);
    return { bytes, segments: count, remuxed, notes, requests };
  } catch (e) {
    const wasCancelled = cancelled() || (e instanceof WebdlError && e.code === "cancelled");
    // Cancel and failure remove every segment and the state file; a live playlist never wrote any.
    if (!(e instanceof WebdlError && e.code === "hls-live")) {
      await cleanSegments(opts.temp, Math.max(count, 8));
      await removeState(stateFile);
    }
    if (wasCancelled && !(e instanceof WebdlError)) {
      throw new WebdlError("The download was cancelled.", 499, "cancelled");
    }
    if (e instanceof WebdlError) throw e;
    throw new WebdlError(`The HLS download failed: ${e instanceof Error ? e.message : String(e)}`, 502, "hls-failed");
  } finally {
    opts.signal?.removeEventListener("abort", abortAll);
  }

  /** One segment: its own file, its own resume offset, its own retries. */
  async function fetchSegment(index: number): Promise<void> {
    const url = segmentUrls[index];
    const file = SEG_FILE(opts.temp, index);
    let have = await sizeOf(file);
    written[index] = have;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
      const headers: Record<string, string> = { ...opts.headers };
      if (have > 0) headers.Range = `bytes=${have}-`;
      let res: Response;
      try {
        res = await doFetch(url, { headers, redirect: "follow", signal: controller.signal });
      } catch (e) {
        if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
        lastError = e;
        if (attempt > retries) break;
        await sleep(400 * attempt);
        continue;
      }
      const entry: HlsRequestLog = { url: res.url || url, status: res.status, range: headers.Range, wrote: 0 };
      requests.push(entry);
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel().catch(() => {});
        throw new WebdlError(`Segment ${index} answered HTTP ${res.status}.`, 502, "hls-segment");
      }
      if (have > 0 && res.status !== 206) have = 0; // Range ignored: write this segment again, never append twice
      const before = have;
      let streamError: Error | null = null;
      const out = createWriteStream(file, { flags: have > 0 ? "a" : "w" });
      const reader = res.body?.getReader();
      if (reader) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
            have += value.byteLength;
            written[index] = have;
            if (!out.write(value)) await once(out, "drain");
          }
        } catch (e) {
          if (e instanceof WebdlError) {
            out.destroy();
            await reader.cancel().catch(() => {});
            throw e;
          }
          streamError = e instanceof Error ? e : new Error(String(e));
          await reader.cancel().catch(() => {});
        }
        await new Promise<void>((resolve) => out.end(() => resolve()));
        have = await sizeOf(file);
        written[index] = have;
      }
      entry.wrote = have - before;
      lastError = streamError;
      // A connection that closes cleanly early is still a short segment: the host says how many bytes it has, so check.
      const crEnd = /bytes\s+\d+-(\d+)/i.exec(res.headers.get("content-range") ?? "")?.[1];
      const length = Number(res.headers.get("content-length") ?? "");
      const expected = crEnd !== undefined ? Number(crEnd) + 1 : res.status === 200 && Number.isFinite(length) && length > 0 ? length : null;
      if (!streamError && expected !== null && have < expected) {
        streamError = new Error(`the connection closed at ${have} of ${expected} byte(s)`);
      }
      lastError = streamError;
      if (!streamError) return;
      if (attempt > retries) break;
      await sleep(400 * attempt);
    }
    throw new WebdlError(
      `Segment ${index} stopped at ${have} byte(s): ${lastError instanceof Error ? lastError.message : "the connection stayed closed"}.`,
      502,
      "hls-segment",
    );
  }
}
