/**
 * HLS VOD through the same durable transfer as a plain file: the media playlist is read, every segment is downloaded with
 * the captured headers (and resumed inside its own offset), the segments are joined in playlist order and FFmpeg remuxes
 * the result without re-encoding. A live playlist is not handled here: the caller keeps the FFmpeg copy for that.
 *
 * Fragmented MP4 playlists (`#EXT-X-MAP`) get their init segment before the media segments, and a separate audio
 * rendition from the master playlist is downloaded and muxed with the video. The final file is checked with ffprobe
 * before the download is reported as complete, so an unreadable file never reaches the importer.
 *
 * A changed playlist (different segment count or #EXT-X-MEDIA-SEQUENCE) restarts the job from zero, because its segments no
 * longer line up. Cancel and failure delete every segment and the state file.
 */
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { probeFile } from "@shared/probe";
import { isMasterPlaylist, parseMasterAudioUrl, parseMasterPlaylist, parseMediaPlaylist, type MediaPlaylist } from "./media";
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
  /** Separate audio rendition segments downloaded from the master playlist (0 when the variant carries its own audio). */
  audioSegments: number;
  /** false = the joined file was kept because FFmpeg could not remux it. */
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
  remux?: (joined: string, final: string, audio?: string) => Promise<boolean>;
  /** Check that the final file is readable media. Default: ffprobe finds a video stream. */
  verify?: (file: string) => Promise<boolean>;
}

const baseOf = (temp: string) => temp.replace(/\.part$/, "");
const SEG_FILE = (temp: string, index: number) => `${baseOf(temp)}.seg.${index}`;
const AUDIO_SEG_FILE = (temp: string, index: number) => `${baseOf(temp)}.aseg.${index}`;
const INIT_FILE = (temp: string, index: number) => `${baseOf(temp)}.init.${index}`;
const AUDIO_INIT_FILE = (temp: string, index: number) => `${baseOf(temp)}.ainit.${index}`;
const AUDIO_JOINED = (temp: string) => `${baseOf(temp)}.audio`;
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
  let audioUrl: string | undefined;
  if (isMasterPlaylist(res.text)) {
    audioUrl = parseMasterAudioUrl(res.text, res.url) ?? undefined;
    const variant = parseMasterPlaylist(res.text, res.url)[0];
    if (!variant) throw new WebdlError("The master playlist has no variant.", 502, "hls-playlist");
    res = await fetchText(variant.url, headers, fetchImpl, signal);
    if (!res.ok) throw new WebdlError(`The variant playlist answered HTTP ${res.status}.`, 502, "hls-playlist");
  }
  const media = parseMediaPlaylist(res.text, res.url);
  if (!media.segments.length) throw new WebdlError("The playlist lists no segments.", 502, "hls-playlist");
  return { media, audioUrl };
}

async function readMediaPlaylist(url: string, headers: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<MediaPlaylist> {
  const res = await fetchText(url, headers, fetchImpl, signal);
  if (!res.ok) throw new WebdlError(`The audio playlist answered HTTP ${res.status}.`, 502, "hls-playlist");
  const media = parseMediaPlaylist(res.text, res.url);
  if (!media.segments.length) throw new WebdlError("The audio playlist lists no segments.", 502, "hls-playlist");
  return media;
}

/** FFmpeg remux, no re-encode. Returns false instead of throwing: a broken remux must not lose the download. */
export function remuxWithFfmpeg(joined: string, final: string, audio?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const args = ["-y", "-nostdin", "-loglevel", "error", "-i", joined];
    if (audio) args.push("-i", audio, "-map", "0:v:0", "-map", "1:a:0?");
    else args.push("-map", "0:v:0?", "-map", "0:a:0?");
    args.push("-c", "copy", "-f", "matroska", final);
    const proc = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-1500)));
    proc.once("error", () => resolve(false));
    proc.once("close", async (code) => {
      if (code !== 0) {
        console.log(`[webdl] remux failed (ffmpeg exit ${code}): ${stderr.trim().split("\n").slice(-2).join(" ")}`);
        return resolve(false);
      }
      try {
        const st = await stat(final);
        if (st.size > 0) return resolve(true);
      } catch {
        /* fall through */
      }
      console.log("[webdl] remux failed: ffmpeg wrote no output file");
      resolve(false);
    });
  });
}

/** Default final-file check: ffprobe must find a video stream. */
async function verifyWithFfprobe(file: string): Promise<boolean> {
  try {
    const probe = await probeFile(file);
    return probe.streams.some((s) => s.type === "video");
  } catch (e) {
    console.log(`[webdl] ffprobe could not read ${path.basename(file)}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    return false;
  }
}

/** Bytes of every segment, joined in playlist order into `temp`, with each init segment before the segments it applies to. */
async function joinSegments(temp: string, entries: { file: string; mapFile?: string }[]): Promise<number> {
  const out = createWriteStream(temp, { flags: "w" });
  let written = 0;
  let lastMap: string | undefined;
  try {
    for (const entry of entries) {
      if (entry.mapFile && entry.mapFile !== lastMap) {
        for await (const chunk of createReadStream(entry.mapFile)) {
          written += (chunk as Buffer).length;
          if (!out.write(chunk)) await once(out, "drain");
        }
        lastMap = entry.mapFile;
      }
      for await (const chunk of createReadStream(entry.file)) {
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

/** Delete every temp file next to `temp` (segments, init segments, joined audio). */
export async function cleanHlsTemp(temp: string): Promise<void> {
  const dir = path.dirname(temp);
  const base = path.basename(baseOf(temp));
  const prefixes = [`${base}.seg.`, `${base}.aseg.`, `${base}.init.`, `${base}.ainit.`];
  const exact = new Set([`${base}.audio`]);
  try {
    for (const name of await readdir(dir)) {
      if (prefixes.some((p) => name.startsWith(p)) || exact.has(name)) await rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  } catch {
    // no temp folder yet
  }
}

async function cleanSegments(temp: string): Promise<void> {
  await cleanHlsTemp(temp);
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
  let audioCount = 0;
  let state: TransferState | null = null;
  let written: number[] = [];
  let audioWritten: number[] = [];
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
    const { media, audioUrl } = await readPlaylist(opts.url, opts.headers, doFetch, controller.signal);
    if (!media.hasEndlist) throw new WebdlError("The playlist has no #EXT-X-ENDLIST: a live stream.", 400, "hls-live");
    if (media.encryption) throw new WebdlError(`The playlist is encrypted (${media.encryption}); encrypted HLS is not supported.`, 400, "hls-encrypted");
    if (media.byteRange) throw new WebdlError("The playlist uses byte-range segments, which are not supported.", 400, "hls-byterange");
    const audioMedia = audioUrl ? await readMediaPlaylist(audioUrl, opts.headers, doFetch, controller.signal) : null;
    if (audioMedia && !audioMedia.hasEndlist) throw new WebdlError("The audio playlist has no #EXT-X-ENDLIST: a live stream.", 400, "hls-live");
    if (audioMedia?.encryption) throw new WebdlError(`The audio playlist is encrypted (${audioMedia.encryption}); encrypted HLS is not supported.`, 400, "hls-encrypted");
    if (audioMedia?.byteRange) throw new WebdlError("The audio playlist uses byte-range segments, which are not supported.", 400, "hls-byterange");

    count = media.segments.length;
    audioCount = audioMedia?.segments.length ?? 0;
    const totalCount = count + audioCount;
    const signature = `${count}:${media.mediaSequence}${media.map ? `:${media.map}` : ""}`;
    notes.push(`${count} segment(s) from a VOD playlist (media sequence ${media.mediaSequence})`);
    if (audioCount) notes.push(`${audioCount} audio segment(s) from the master playlist's audio rendition`);
    if (media.map) notes.push("fragmented MP4 playlist: the init segment is joined before the media segments");

    if (opts.resume && (opts.resume.signature ?? "") !== signature) {
      notes.push(`the playlist changed (${opts.resume.signature ?? "unknown"} -> ${signature}): restarting from zero`);
      console.log(`[webdl] ${jobId}: the playlist changed (${opts.resume.signature ?? "unknown"} -> ${signature}): restarting from zero`);
      await cleanSegments(opts.temp);
      await removeState(stateFile);
    }

    written = [];
    for (let i = 0; i < count; i++) written.push(await sizeOf(SEG_FILE(opts.temp, i)));
    audioWritten = Array.from({ length: audioCount }, () => 0);
    // Audio is downloaded fresh on every run: its offsets are not stored in the video resume state.
    for (let i = 0; i < audioCount; i++) await rm(AUDIO_SEG_FILE(opts.temp, i), { force: true }).catch(() => {});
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

    // Init segments (#EXT-X-MAP) come first: one file per unique map URL, for video and audio.
    const videoMapFiles = new Map<string, string>();
    for (const [i, url] of [...new Set(media.segments.map((s) => s.map).filter((u): u is string => !!u))].entries()) {
      const file = INIT_FILE(opts.temp, i);
      await fetchInit(url, file, `Init segment ${i}`);
      videoMapFiles.set(url, file);
    }
    const audioMapFiles = new Map<string, string>();
    if (audioMedia) {
      for (const [i, url] of [...new Set(audioMedia.segments.map((s) => s.map).filter((u): u is string => !!u))].entries()) {
        const file = AUDIO_INIT_FILE(opts.temp, i);
        await fetchInit(url, file, `Audio init segment ${i}`);
        audioMapFiles.set(url, file);
      }
    }

    let next = 0;
    let done = 0;
    const totalBytes = () => written.reduce((a, b) => a + b, 0) + audioWritten.reduce((a, b) => a + b, 0);
    const runOne = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= count) return;
        await fetchSegment(index, media.segments[index].url, SEG_FILE(opts.temp, index), written, `Segment ${index}`);
        done++;
        opts.onProgress?.({ bytes: totalBytes(), segments: totalCount, done, total: totalCount });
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

    if (audioMedia) {
      let audioNext = 0;
      const runAudio = async (): Promise<void> => {
        for (;;) {
          const index = audioNext++;
          if (index >= audioCount) return;
          await fetchSegment(index, audioMedia.segments[index].url, AUDIO_SEG_FILE(opts.temp, index), audioWritten, `Audio segment ${index}`);
          done++;
          opts.onProgress?.({ bytes: totalBytes(), segments: totalCount, done, total: totalCount });
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(connections, audioCount) }, () => runAudio()).map((p) =>
          p.catch((e) => {
            controller.abort();
            throw e;
          }),
        ),
      );
    }

    const videoBytes = await joinSegments(
      opts.temp,
      media.segments.map((s, i) => ({ file: SEG_FILE(opts.temp, i), mapFile: s.map ? videoMapFiles.get(s.map) : undefined })),
    );
    let audioBytes = 0;
    let audioJoined: string | undefined;
    if (audioMedia && audioCount) {
      audioJoined = AUDIO_JOINED(opts.temp);
      audioBytes = await joinSegments(
        audioJoined,
        audioMedia.segments.map((s, i) => ({ file: AUDIO_SEG_FILE(opts.temp, i), mapFile: s.map ? audioMapFiles.get(s.map) : undefined })),
      );
    }
    const bytes = videoBytes + audioBytes;
    opts.onProgress?.({ bytes, segments: totalCount, done: totalCount, total: totalCount });

    const remuxed = await (opts.remux ?? remuxWithFfmpeg)(opts.temp, opts.final, audioJoined);
    if (!remuxed) {
      if (audioJoined) {
        await rm(opts.final, { force: true }).catch(() => {});
        throw new WebdlError("FFmpeg could not mux the downloaded video and audio into an MKV file.", 502, "hls-remux");
      }
      notes.push("ffmpeg could not remux the joined file; the joined file was kept");
      await rm(opts.final, { force: true });
      await rename(opts.temp, opts.final);
    } else {
      await rm(opts.temp, { force: true }).catch(() => {});
      if (audioJoined) await rm(audioJoined, { force: true }).catch(() => {});
    }

    // Never report a file as complete before ffprobe can read it: the importer probes it right after this returns.
    const verify = opts.verify ?? verifyWithFfprobe;
    if (!(await verify(opts.final))) {
      await rm(opts.final, { force: true }).catch(() => {});
      throw new WebdlError("The downloaded file could not be read by ffprobe after the mux.", 502, "hls-unreadable");
    }

    await cleanSegments(opts.temp);
    await removeState(stateFile);
    return { bytes, segments: count, audioSegments: audioCount, remuxed, notes, requests };
  } catch (e) {
    const wasCancelled = cancelled() || (e instanceof WebdlError && e.code === "cancelled");
    // Cancel and failure remove every segment and the state file; a live playlist never wrote any.
    if (!(e instanceof WebdlError && e.code === "hls-live")) {
      await cleanSegments(opts.temp);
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

  /** One init segment: fetched whole, with retries. */
  async function fetchInit(url: string, file: string, label: string): Promise<void> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
      try {
        const res = await doFetch(url, { headers: opts.headers, redirect: "follow", signal: controller.signal });
        const entry: HlsRequestLog = { url: res.url || url, status: res.status, wrote: 0 };
        requests.push(entry);
        if (res.status !== 200 && res.status !== 206) {
          await res.body?.cancel().catch(() => {});
          throw new WebdlError(`${label} answered HTTP ${res.status}.`, 502, "hls-init");
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error("the response was empty");
        await writeFile(file, buf);
        entry.wrote = buf.length;
        return;
      } catch (e) {
        if (e instanceof WebdlError) throw e;
        if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
        lastError = e;
        if (attempt > retries) break;
        await sleep(400 * attempt);
      }
    }
    throw new WebdlError(`${label} could not be downloaded: ${lastError instanceof Error ? lastError.message : "the connection stayed closed"}.`, 502, "hls-init");
  }

  /** One segment: its own file, its own resume offset, its own retries. */
  async function fetchSegment(index: number, url: string, file: string, offsets: number[], label: string): Promise<void> {
    let have = await sizeOf(file);
    offsets[index] = have;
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
        throw new WebdlError(`${label} answered HTTP ${res.status}.`, 502, "hls-segment");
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
            offsets[index] = have;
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
        offsets[index] = have;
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
      `${label} stopped at ${have} byte(s): ${lastError instanceof Error ? lastError.message : "the connection stayed closed"}.`,
      502,
      "hls-segment",
    );
  }
}
