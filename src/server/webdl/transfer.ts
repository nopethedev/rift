/**
 * The last mile: one media file, from the CDN to the library, through a temp file.
 *
 * The host checks the captured headers (Referer, Origin, User-Agent, Accept, Cookie), so every request copies them. The
 * file is split into ranged segments (`WEB_DL_CONNECTIONS`, default 8) that run at the same time: one slow connection is
 * the usual reason a host download takes hours. Each segment resumes on its own with `Range: bytes=<have>-` when it
 * drops, the segments are merged in index order, the byte count is compared with `Content-Length`, the first bytes are
 * probed as a real video, and only then does the temp file replace the final name. Any failure removes every temp file.
 *
 * A server that answers `200` to a ranged request is handled: the parallel attempt is dropped and the file is written by
 * one connection from zero, never appended twice.
 */
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { probeFile } from "@shared/probe";
import { redactedHeaders, removeState, stateFileFor, writeState, type TransferState } from "./resume";
import { WebdlError } from "./types";

export interface TransferRequest {
  url: string;
  status: number;
  /** Range header this request asked with (absent on the first one). */
  range?: string;
  /** Bytes this response added to the file. */
  wrote: number;
}

export interface TransferProbe {
  source: "head" | "full";
  container: string;
  video: boolean;
  codec?: string;
  height?: number;
}

export interface TransferResult {
  bytes: number;
  /** From Content-Length / Content-Range; null when the CDN did not say. */
  total: number | null;
  requests: TransferRequest[];
  probe: TransferProbe | null;
  /** How many ranged segments ran at the same time (1 = single connection). */
  connections: number;
  notes: string[];
}

export interface TransferOptions {
  url: string;
  headers: Record<string, string>;
  /** Temp file the bytes go to. Removed on every failure. */
  temp: string;
  /** Where the finished file goes. The temp file is renamed onto it. */
  final: string;
  /** Ranged segments at the same time. Defaults to WEB_DL_CONNECTIONS, clamped to 1..16. */
  connections?: number;
  /** Refuse to download more than this (used to keep a test run small). */
  limitBytes?: number;
  /** Extra attempts after a dropped connection (default 3). Each one asks with Range. */
  retries?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (state: { bytes: number; total: number | null }) => void;
  /** ffprobe the first bytes (default true). Tests turn it off: no ffprobe there. */
  probe?: boolean;
  /** Page the stream came from; kept in the state file so a restart can get fresh cookies. */
  pageUrl?: string;
  /** Where the durable state goes. Default: `<job>.state.json` beside the temp file. */
  statePath?: string;
  /** State from an earlier run: continue its segments instead of starting the file again. */
  resume?: TransferState;
}

const HEAD_BYTES = 1 << 20;
const PROGRESS_MS = 250;
const MAX_CONNECTIONS = 16;
const DEFAULT_CONNECTIONS = 8;
const SLEEP_MS = 400;

/** WEB_DL_CONNECTIONS, clamped to 1..16, with an explicit option winning over the environment. */
export function resolveConnections(value?: number): number {
  const env = process.env.WEB_DL_CONNECTIONS;
  const raw = value ?? (env === undefined || env === "" ? DEFAULT_CONNECTIONS : Number(env));
  const n = Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_CONNECTIONS;
  return Math.min(MAX_CONNECTIONS, Math.max(1, n));
}

const sizeOf = async (file: string): Promise<number> => {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stop a write stream and wait until its file handle is closed. A `destroy()` on its own returns before the asynchronous
 * `open()` finished, so the file can be created again after the caller removed it.
 */
const closeWriteStream = (out: ReturnType<typeof createWriteStream>): Promise<void> =>
  new Promise<void>((resolve) => {
    if (out.closed) return resolve();
    // `close` comes after the file handle is closed (or after a failed open): only then is the path stable again.
    out.once("close", () => resolve());
    out.once("error", () => resolve());
    out.destroy();
    // A stream that never emits close must not hang a failed download.
    setTimeout(resolve, 5000).unref?.();
  });

const segmentFile = (temp: string, index: number) => `${temp}.part.${index}`;

/** Remove the temp file and every segment left beside it. */
async function removeTemp(temp: string, connections: number): Promise<void> {
  await rm(temp, { force: true }).catch(() => {});
  for (let i = 0; i < Math.max(connections, MAX_CONNECTIONS); i++) await rm(segmentFile(temp, i), { force: true }).catch(() => {});
  await rm(`${temp}.head`, { force: true }).catch(() => {});
}

function totalFrom(res: Response, have: number): number | null {
  const range = res.headers.get("content-range");
  const fromRange = range ? /\/(\d+)\s*$/.exec(range) : null;
  if (fromRange) return Number(fromRange[1]);
  const length = Number(res.headers.get("content-length") ?? "");
  if (!Number.isFinite(length) || length <= 0) return null;
  return res.status === 206 ? have + length : length;
}

/** ffprobe the first bytes; when the head is not enough (MP4 with an index that needs more data) probe the whole file. */
async function probeMedia(file: string): Promise<TransferProbe | null> {
  const head = Buffer.alloc(HEAD_BYTES);
  let read = 0;
  const fh = await open(file, "r");
  try {
    read = (await fh.read(head, 0, HEAD_BYTES, 0)).bytesRead;
  } finally {
    await fh.close();
  }
  if (!read) return null;
  const sample = `${file}.head`;
  await writeFile(sample, head.subarray(0, read));
  const shape = (
    p: { container: string; streams: { type: string; codec: string; height?: number }[] },
    source: "head" | "full",
  ): TransferProbe => {
    const video = p.streams.find((s) => s.type === "video");
    return { source, container: p.container, video: !!video, codec: video?.codec, height: video?.height };
  };
  try {
    return shape(await probeFile(sample), "head");
  } catch {
    try {
      return shape(await probeFile(file), "full");
    } catch (e) {
      throw new WebdlError(
        `ffprobe did not find a video in the file: ${e instanceof Error ? e.message : String(e)}`,
        502,
        "probe-failed",
      );
    }
  } finally {
    await rm(sample, { force: true }).catch(() => {});
  }
}

/** Copy the segment files into `temp` in index order, then delete them. */
async function mergeSegments(temp: string, count: number): Promise<number> {
  const out = createWriteStream(temp, { flags: "w" });
  let written = 0;
  try {
    for (let i = 0; i < count; i++) {
      const input = createReadStream(segmentFile(temp, i));
      for await (const chunk of input) {
        written += (chunk as Buffer).length;
        if (!out.write(chunk)) await once(out, "drain");
      }
    }
  } catch (e) {
    out.destroy();
    throw e;
  }
  await new Promise<void>((resolve) => out.end(() => resolve()));
  for (let i = 0; i < count; i++) await rm(segmentFile(temp, i), { force: true }).catch(() => {});
  return written;
}

const isRangeIgnored = (e: unknown) => e instanceof WebdlError && e.code === "range-ignored";

/** A stored link that answers one of these is expired: the caller resolves the page again and keeps the offsets. */
const EXPIRED_STATUS = new Set([401, 403, 404, 410]);
const isExpired = (e: unknown) => e instanceof WebdlError && e.code === "expired-url";
const expiredError = (where: string, status: number) =>
  new WebdlError(`${where} answered HTTP ${status}: the stored media link has expired.`, 502, "expired-url");

/**
 * Headers for a resumed run: the state file keeps every header but the cookie values (they are `[redacted]`), and the
 * fresh headers win. A placeholder is never sent.
 */
function resumeHeaderSet(stored: Record<string, string> | undefined, fresh: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(stored ?? {})) if (value !== "[redacted]") out[key] = value;
  return { ...out, ...fresh };
}

/**
 * Download `url` into `temp`, then move it to `final`. Throws WebdlError and leaves no file behind on any failure.
 */
export async function downloadFile(opts: TransferOptions): Promise<TransferResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = Math.max(0, opts.retries ?? 3);
  const wanted = resolveConnections(opts.connections);
  const requests: TransferRequest[] = [];
  const notes: string[] = [];
  const controller = new AbortController();
  const abortAll = () => controller.abort();
  opts.signal?.addEventListener("abort", abortAll, { once: true });
  const cancelled = () => opts.signal?.aborted || controller.signal.aborted;

  await mkdir(path.dirname(opts.temp), { recursive: true });

  // The state file holds the signed media URL: a restart tries it first, and only an expired answer forces a new resolve.
  // A caller that has a fresher URL passes a state whose `url` is that URL (see the expired-link retry in manager.ts).
  const baseUrl = opts.resume?.url ?? opts.url;
  const baseHeaders = resumeHeaderSet(opts.resume?.headers, opts.headers);

  let have = await sizeOf(opts.temp);
  let total: number | null = null;
  let lastError: unknown = null;
  let connections = 1;
  const stateFile = opts.statePath ?? stateFileFor(opts.temp);
  const jobId = path.basename(opts.temp).replace(/\.part$/, "");
  let state: TransferState | null = null;
  let lastStateAt = 0;
  let written: number[] = [];
  const saveState = async (status?: TransferState["status"], force = false) => {
    if (!state) return;
    if (!force && Date.now() - lastStateAt < 1_000) return;
    lastStateAt = Date.now();
    if (written.length) state.segments = [...written];
    if (status) state.status = status;
    await writeState(stateFile, state).catch(() => {});
  };

  try {
    // Parallel path: ask for one byte to learn the real total from Content-Range, then split it.
    if (wanted > 1 && have === 0 && !opts.signal?.aborted) {
      let probe: Response | null = null;
      try {
        probe = await doFetch(baseUrl, { headers: { ...baseHeaders, Range: "bytes=0-0" }, redirect: "follow", signal: controller.signal });
      } catch (e) {
        lastError = e;
      }
      if (probe) {
        requests.push({ url: probe.url || opts.url, status: probe.status, range: "bytes=0-0", wrote: 0 });
        const probeTotal = totalFrom(probe, 0);
        if (EXPIRED_STATUS.has(probe.status)) {
          await probe.body?.cancel().catch(() => {});
          throw expiredError("The stored media link", probe.status);
        }
        await probe.body?.cancel().catch(() => {});
        if (probe.status === 206 && probeTotal !== null) {
          total = probeTotal;
          connections = Math.min(wanted, opts.resume?.connections ?? wanted, Math.max(1, probeTotal));
          if (opts.resume) {
            console.log(
              `[webdl] ${jobId}: stored link still valid (HTTP 206 on Range bytes=0-0), continuing the segments at their offsets`,
            );
          }
        } else if (probe.status === 200) {
          notes.push("the server answered 200 to a ranged request: single connection mode");
          console.log("[webdl] server ignored Range on the probe: single connection mode");
        }
      }
    }

    // A finished job's state is no use; a recorded total that the server no longer matches means the file changed.
    if (opts.resume && total !== null && opts.resume.total !== total) {
      notes.push(`the server total changed (${opts.resume.total} -> ${total}): restarting from zero`);
      console.log(`[webdl] ${jobId}: the server total changed (${opts.resume.total} -> ${total}): restarting from zero`);
      await removeTemp(opts.temp, Math.max(wanted, opts.resume.connections));
      have = 0;
      connections = 1;
    }

    if (connections > 1 && total !== null) {
      const size = total;
      const count = connections;
      const chunk = Math.ceil(size / count);
      written = [];
      for (let i = 0; i < count; i++) written.push(await sizeOf(segmentFile(opts.temp, i)));
      state = {
        version: 1,
        jobId,
        pageUrl: opts.pageUrl,
        url: opts.url,
        total: size,
        connections: count,
        segments: [...written],
        temp: opts.temp,
        final: opts.final,
        headers: redactedHeaders(opts.headers),
        status: "running",
        createdAt: opts.resume?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await saveState("running", true);
      let polled = 0;
      const report = () => opts.onProgress?.({ bytes: written.reduce((a, b) => a + b, 0), total: size });
      const timer = setInterval(report, PROGRESS_MS);
      notes.push(`${count} ranged connection(s) of about ${Math.round(chunk / (1024 * 1024)) || 1} MB each`);
      try {
        // One failing segment stops the others: the whole attempt is thrown away and every temp file is deleted.
        await Promise.all(
          Array.from({ length: count }, (_, index) => {
            const start = index * chunk;
            const end = Math.min(size - 1, start + chunk - 1);
            return runSegment({
              ...opts,
              url: baseUrl,
              headers: baseHeaders,
              doFetch,
              retries,
              index,
              start,
              end,
              size,
              requests,
              written,
              signal: controller.signal,
              onBytes: () => void saveState(),
            }).catch((e) => {
              controller.abort();
              throw e;
            });
          }),
        );
      } finally {
        clearInterval(timer);
      }
      polled = written.reduce((a, b) => a + b, 0);
      opts.onProgress?.({ bytes: polled, total: size });
      await saveState("running", true);
      have = await mergeSegments(opts.temp, count);
      if (have !== size) {
        throw new WebdlError(`The merged file has ${have} of ${size} byte(s).`, 502, "download-size");
      }
    } else {
      // Single connection: one stream, resume with Range from the same offset.
      connections = 1;
      for (let attempt = 1; attempt <= retries + 1; attempt++) {
        if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
        const headers: Record<string, string> = { ...baseHeaders };
        if (have > 0) headers.Range = `bytes=${have}-`;
        let res: Response;
        try {
          res = await doFetch(baseUrl, { headers, redirect: "follow", signal: controller.signal });
        } catch (e) {
          if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
          lastError = e;
          if (attempt > retries) break;
          await sleep(SLEEP_MS * attempt);
          continue;
        }
        const entry: TransferRequest = { url: res.url || opts.url, status: res.status, range: headers.Range, wrote: 0 };
        requests.push(entry);
        if (res.status === 416) {
          await res.body?.cancel().catch(() => {});
          break;
        }
        if (EXPIRED_STATUS.has(res.status)) {
          await res.body?.cancel().catch(() => {});
          throw expiredError("The stored media link", res.status);
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new WebdlError(`The CDN answered HTTP ${res.status} for the media file.`, 502, "download-http");
        }
        total = totalFrom(res, have) ?? total;
        if (have > 0 && res.status !== 206) {
          console.log(`[webdl] ${jobId}: the server answered 200 to Range bytes=${have}-: restarting from zero`);
          notes.push(`a segment got HTTP 200 for a nonzero offset (${have}): restarting from zero`);
          have = 0;
        }
        const before = have;
        let streamError: Error | null = null;
        if (res.body) {
          const out = createWriteStream(opts.temp, { flags: have > 0 ? "a" : "w" });
          const reader = res.body.getReader();
          let lastReport = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
              have += value.byteLength;
              checkLimit(have, opts.limitBytes);
              if (!out.write(value)) await once(out, "drain");
              const now = Date.now();
              if (opts.onProgress && now - lastReport >= PROGRESS_MS) {
                lastReport = now;
                opts.onProgress({ bytes: have, total });
              }
            }
          } catch (e) {
            if (e instanceof WebdlError) {
              // Wait for the stream to close: `createWriteStream` opens the file asynchronously, and a destroy that does
              // not wait can open (and so re-create) the temp file after the cleanup removed it.
              await closeWriteStream(out);
              await reader.cancel().catch(() => {});
              throw e;
            }
            streamError = e instanceof Error ? e : new Error(String(e));
            await reader.cancel().catch(() => {});
          }
          await new Promise<void>((resolve) => out.end(() => resolve()));
          have = await sizeOf(opts.temp);
        }
        lastError = streamError;
        written = [have];
        if (!state && total !== null && have > 0) {
          state = {
            version: 1,
            jobId,
            pageUrl: opts.pageUrl,
            url: opts.url,
            total,
            connections: 1,
            segments: [have],
            temp: opts.temp,
            final: opts.final,
            headers: redactedHeaders(opts.headers),
            status: "running",
            createdAt: opts.resume?.createdAt ?? new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          await saveState("running", true);
        }
        entry.wrote = have - before;
        opts.onProgress?.({ bytes: have, total });
        if (!lastError && total !== null && have >= total) break;
        if (!lastError && total === null) break;
        if (attempt > retries) break;
        await sleep(SLEEP_MS * attempt);
      }
    }

    if (cancelled()) throw new WebdlError("The download was cancelled.", 499, "cancelled");
    if (total !== null && have !== total) {
      throw new WebdlError(
        `The download stopped at ${have} of ${total} byte(s) after ${requests.length} request(s): ` +
          `${lastError instanceof Error ? lastError.message : "the connection stayed closed"}.`,
        502,
        "download-size",
      );
    }
    if (have === 0) {
      throw new WebdlError(
        `The download failed: ${lastError instanceof Error ? lastError.message : "the CDN sent no bytes"}.`,
        502,
        "download-failed",
      );
    }

    const probe = opts.probe === false ? null : await probeMedia(opts.temp);
    if (probe && !probe.video) {
      throw new WebdlError(`The file has no video stream (ffprobe: ${probe.container}).`, 502, "not-video");
    }
    await rm(opts.final, { force: true });
    await rename(opts.temp, opts.final);
    await removeState(stateFile);
    return { bytes: have, total, requests, probe, connections, notes };
  } catch (e) {
    // An expired link is not a failure of the bytes: keep the segments and the state so the caller can resolve again.
    if (isExpired(e) && !cancelled()) {
      if (state) await saveState("running", true);
      throw e;
    }
    const wasCancelled = cancelled() || (e instanceof WebdlError && e.code === "cancelled");
    if (wasCancelled && state) await saveState("cancelled", true);
    await removeTemp(opts.temp, Math.max(connections, opts.resume?.connections ?? 0, 8));
    if (!wasCancelled) await removeState(stateFile);
    if (isRangeIgnored(e) && !opts.signal?.aborted) {
      // The ranged probe said 206 but a segment got 200: start again with one connection.
      console.log("[webdl] a segment got 200 instead of 206: falling back to one connection");
      return downloadFile({ ...opts, connections: 1, onProgress: opts.onProgress });
    }
    if (e instanceof WebdlError) throw e;
    throw new WebdlError(`The download failed: ${e instanceof Error ? e.message : String(e)}`, 502, "download-failed");
  } finally {
    opts.signal?.removeEventListener("abort", abortAll);
  }
}

function checkLimit(bytes: number, limit?: number): void {
  if (limit && bytes > limit) {
    throw new WebdlError(`The file is larger than the ${Math.round(limit / (1024 * 1024))} MB cap for this run.`, 413, "download-cap");
  }
}

interface SegmentInput extends TransferOptions {
  doFetch: typeof fetch;
  retries: number;
  index: number;
  start: number;
  end: number;
  size: number;
  requests: TransferRequest[];
  written: number[];
  signal: AbortSignal;
  onBytes?: () => void;
}

/** One ranged segment. Its own retries ask from its own offset, so a drop never restarts the whole file. */
async function runSegment(input: SegmentInput): Promise<void> {
  const file = segmentFile(input.temp, input.index);
  let have = await sizeOf(file);
  input.written[input.index] = have;
  if (have > 0) {
    console.log(
      `[webdl] segment ${input.index}: resuming at byte ${input.start + have} from ${have} byte(s) already in ${path.basename(file)}`,
    );
  }
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= input.retries + 1; attempt++) {
    if (input.signal.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
    const from = input.start + have;
    if (from > input.end) return; // this segment was already complete before the restart
    let res: Response;
    try {
      res = await input.doFetch(input.url, {
        headers: { ...input.headers, Range: `bytes=${from}-${input.end}` },
        redirect: "follow",
        signal: input.signal,
      });
    } catch (e) {
      if (input.signal.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
      lastError = e;
      if (attempt > input.retries) break;
      await sleep(SLEEP_MS * attempt);
      continue;
    }
    const before = have;
    const entry: TransferRequest = { url: res.url || input.url, status: res.status, range: `bytes=${from}-${input.end}`, wrote: 0 };
    input.requests.push(entry);
    if (EXPIRED_STATUS.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw expiredError(`Segment ${input.index}`, res.status);
    }
    if (res.status === 200) {
      await res.body?.cancel().catch(() => {});
      throw new WebdlError("The server ignored Range (HTTP 200).", 502, "range-ignored");
    }
    if (!res.ok || res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      throw new WebdlError(`Segment ${input.index} got HTTP ${res.status}.`, 502, "download-http");
    }
    // The offset must be honoured: a Content-Range that starts anywhere else would put bytes in the wrong place.
    const cr = res.headers.get("content-range") ?? "";
    const crStart = /bytes\s+(\d+)-/i.exec(cr)?.[1];
    if (crStart !== undefined && Number(crStart) !== from) {
      await res.body?.cancel().catch(() => {});
      throw new WebdlError(
        `Segment ${input.index} asked for bytes=${from}- but Content-Range starts at ${crStart} (${cr}).`,
        502,
        "range-mismatch",
      );
    }
    console.log(
      `[webdl] segment ${input.index}: has ${have} byte(s), asked Range bytes=${from}-${input.end}, ` +
        `got HTTP 206 Content-Range ${cr || "(none)"}${have > 0 ? " - continues at the offset" : ""}`,
    );
    const out = createWriteStream(file, { flags: have > 0 ? "a" : "w" });
    const reader = res.body?.getReader();
    let streamError: Error | null = null;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (input.signal.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
          have += value.byteLength;
          input.written[input.index] += value.byteLength;
          input.onBytes?.();
          checkLimit(input.written.reduce((a, b) => a + b, 0), input.limitBytes);
          if (!out.write(value)) await once(out, "drain");
        }
      } catch (e) {
        if (e instanceof WebdlError) {
          await closeWriteStream(out);
          await reader.cancel().catch(() => {});
          throw e;
        }
        streamError = e instanceof Error ? e : new Error(String(e));
        await reader.cancel().catch(() => {});
      }
      await new Promise<void>((resolve) => out.end(() => resolve()));
      have = await sizeOf(file);
    }
    entry.wrote = have - before;
    lastError = streamError;
    input.written[input.index] = have;
    if (!streamError && have >= input.end - input.start + 1) return;
    if (attempt > input.retries) break;
    await sleep(SLEEP_MS * attempt);
  }
  if (have >= input.end - input.start + 1) return;
  throw new WebdlError(
    `Segment ${input.index} stopped at ${have} of ${input.end - input.start + 1} byte(s): ` +
      `${lastError instanceof Error ? lastError.message : "the connection stayed closed"}.`,
    502,
    "download-size",
  );
}
