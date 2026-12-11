/**
 * The last mile: one media file, from the CDN to the library, through a temp file.
 *
 * The host checks the captured headers (Referer, Origin, User-Agent, Accept, Cookie), so the request copies them. The
 * transfer is resumable: when the connection drops, the next request asks for the rest with `Range: bytes=<have>-`. A
 * server that ignores the range header is detected (a 200 answer to a ranged request) and the file is written again from
 * zero, never appended twice. At the end the byte count is compared with `Content-Length`, the first bytes are probed as a
 * real video, and only then does the temp file replace the final name. Any failure removes the temp file: no orphans.
 */
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { probeFile } from "@shared/probe";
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
}

export interface TransferOptions {
  url: string;
  headers: Record<string, string>;
  /** Temp file the bytes go to. Removed on every failure. */
  temp: string;
  /** Where the finished file goes. The temp file is renamed onto it. */
  final: string;
  /** Refuse to download more than this (used to keep a test run small). */
  limitBytes?: number;
  /** Extra attempts after a dropped connection (default 3). Each one asks with Range. */
  retries?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (state: { bytes: number; total: number | null }) => void;
  /** ffprobe the first bytes (default true). Tests turn it off: no ffprobe there. */
  probe?: boolean;
}

const HEAD_BYTES = 1 << 20;
const PROGRESS_MS = 250;

const sizeOf = async (file: string): Promise<number> => {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function totalFrom(res: Response, have: number): number | null {
  const range = res.headers.get("content-range");
  const fromRange = range ? /\/(\d+)\s*$/.exec(range) : null;
  if (fromRange) return Number(fromRange[1]);
  const length = Number(res.headers.get("content-length") ?? "");
  if (!Number.isFinite(length) || length <= 0) return null;
  return res.status === 206 ? have + length : length;
}

/** ffprobe the first bytes; when the head is not enough (MP4 with the index at the end) probe the whole file. */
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
    // A partial head (moov box at the end of the file) is not a readable video; the complete file is.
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

/**
 * Download `url` into `temp`, then move it to `final`. Throws WebdlError and leaves no file behind on any failure.
 */
export async function downloadFile(opts: TransferOptions): Promise<TransferResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = Math.max(0, opts.retries ?? 3);
  const requests: TransferRequest[] = [];
  await mkdir(path.dirname(opts.temp), { recursive: true });

  let have = await sizeOf(opts.temp);
  let total: number | null = null;
  let lastError: unknown = null;

  try {
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      if (opts.signal?.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
      const headers: Record<string, string> = { ...opts.headers };
      if (have > 0) headers.Range = `bytes=${have}-`;
      let res: Response;
      try {
        res = await doFetch(opts.url, { headers, redirect: "follow", signal: opts.signal });
      } catch (e) {
        if (opts.signal?.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
        lastError = e;
        if (attempt > retries) break;
        await sleep(400 * attempt);
        continue;
      }

      const entry: TransferRequest = { url: res.url || opts.url, status: res.status, range: headers.Range, wrote: 0 };
      requests.push(entry);
      if (res.status === 416) {
        await res.body?.cancel().catch(() => {});
        break;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new WebdlError(`The CDN answered HTTP ${res.status} for the media file.`, 502, "download-http");
      }
      total = totalFrom(res, have) ?? total;
      // A 200 to a ranged request means the server ignored Range: write the file again from zero, never append twice.
      if (have > 0 && res.status !== 206) have = 0;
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
            if (opts.signal?.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
            have += value.byteLength;
            if (opts.limitBytes && have > opts.limitBytes) {
              throw new WebdlError(
                `The file is larger than the ${Math.round(opts.limitBytes / (1024 * 1024))} MB cap for this run.`,
                413,
                "download-cap",
              );
            }
            if (!out.write(value)) await once(out, "drain");
            const now = Date.now();
            if (opts.onProgress && now - lastReport >= PROGRESS_MS) {
              lastReport = now;
              opts.onProgress({ bytes: have, total });
            }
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
        // Close the file and trust the disk: a dropped stream can leave fewer bytes than were counted.
        await new Promise<void>((resolve) => out.end(() => resolve()));
        have = await sizeOf(opts.temp);
      }
      lastError = streamError;

      entry.wrote = have - before;
      opts.onProgress?.({ bytes: have, total });
      if (!lastError && total !== null && have >= total) break;
      if (!lastError && total === null) break;
      if (attempt > retries) break;
      await sleep(400 * attempt);
    }

    if (opts.signal?.aborted) throw new WebdlError("The download was cancelled.", 499, "cancelled");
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
    return { bytes: have, total, requests, probe };
  } catch (e) {
    await rm(opts.temp, { force: true }).catch(() => {});
    await rm(`${opts.temp}.head`, { force: true }).catch(() => {});
    if (e instanceof WebdlError) throw e;
    throw new WebdlError(`The download failed: ${e instanceof Error ? e.message : String(e)}`, 502, "download-failed");
  }
}
