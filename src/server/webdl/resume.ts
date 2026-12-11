/**
 * Durable state for a host download, so a restart continues instead of starting over.
 *
 * One small JSON sits beside the temp files: `<job>.state.json` (the temp file is `<job>.part`). It holds the real total,
 * the segment count, how many bytes each segment has, the final path and the captured headers with the cookie values
 * taken out (a file on disk must never carry them). The segments themselves are the truth on restart: the transfer
 * appends from each segment's file size, so a lost buffer can never double-write.
 */
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface TransferState {
  version: 1;
  jobId: string;
  /** "file" (one byte range per connection) or "hls" (one file per playlist segment). */
  kind?: "file" | "hls";
  /** HLS only: `<segment count>:<media sequence>`. A different value means the playlist was rebuilt. */
  signature?: string;
  /** Page the stream came from, needed to get fresh cookies after a restart. */
  pageUrl?: string;
  url: string;
  /** Server total in bytes. 0 for HLS, where the playlist does not state a byte size. */
  total: number;
  connections: number;
  /** Bytes recorded per segment, index order (HLS: one entry per playlist segment; file: one per byte range). */
  segments: number[];
  temp: string;
  final: string;
  /** Replay headers with cookie values replaced by `[redacted]`. */
  headers: Record<string, string>;
  status: "running" | "cancelled" | "done";
  createdAt: string;
  updatedAt: string;
}

/** `<job>.part` -> `<job>.state.json` (the job id is the file name without `.part`). */
export const stateFileFor = (temp: string): string =>
  temp.endsWith(".part") ? `${temp.slice(0, -".part".length)}.state.json` : `${temp}.state.json`;

/** Header names stay, cookie values go. */
export function redactedHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = /^cookie$/i.test(key) ? "[redacted]" : value;
  }
  return out;
}

/** Write atomically: a crash mid-write must not leave half a JSON file behind. */
export async function writeState(file: string, state: TransferState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 1));
  await rename(tmp, file);
}

export async function readState(file: string): Promise<TransferState | null> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as TransferState;
    if (raw?.version !== 1 || !raw.url || !raw.temp || !Array.isArray(raw.segments)) return null;
    return raw;
  } catch {
    return null;
  }
}

export async function removeState(file: string): Promise<void> {
  await rm(file, { force: true }).catch(() => {});
}

/** Unfinished jobs in one temp directory: only `running` states with at least one segment on disk. A cancelled job is never returned. */
/** Every readable state file, finished or not: the boot sweep needs the ones a finished row left behind. */
export async function listStates(tempDir: string): Promise<TransferState[]> {
  let names: string[] = [];
  try {
    names = (await readdir(tempDir)).filter((n) => n.endsWith(".state.json"));
  } catch {
    return [];
  }
  const out: TransferState[] = [];
  for (const name of names) {
    const state = await readState(path.join(tempDir, name));
    if (state) out.push(state);
  }
  return out;
}

export async function listUnfinished(tempDir: string): Promise<TransferState[]> {
  let names: string[] = [];
  try {
    names = (await readdir(tempDir)).filter((n) => n.endsWith(".state.json"));
  } catch {
    return [];
  }
  const out: TransferState[] = [];
  for (const name of names) {
    const state = await readState(path.join(tempDir, name));
    if (!state || state.status !== "running") continue;
    // HLS states carry no byte total, so the segments on disk decide whether there is anything to continue.
    if (!state.total && state.segments.every((n) => n <= 0)) continue;
    if (state.total && state.segments.every((n) => n <= 0)) continue;
    out.push(state);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
