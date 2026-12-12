/** Delete everything a host job wrote for itself: temp file, HLS segments, state file. Never touches the final file. */
import "server-only";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { removeState, stateFileFor } from "./resume";

export interface TempFilesInput {
  /** `<job>.part` (the joined MP4/HLS temp). */
  temp: string;
  /** Temp folder that holds the `<job>.seg.*` files; defaults to the folder of `temp`. */
  tempDir?: string;
}

export interface TempCleanResult {
  removed: string[];
}

export async function removeJobTemp(input: TempFilesInput): Promise<TempCleanResult> {
  const removed: string[] = [];
  const dir = input.tempDir ?? path.dirname(input.temp);
  const job = path.basename(input.temp).replace(/\.part$/, "");
  // `${job}.frame.` is the live frame and its URL note: the watch dies with the job, never left on disk.
  const prefixes = [`${job}.seg.`, `${job}.part.`, `${job}.frame.`];
  await rm(input.temp, { force: true });
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (prefixes.some((p) => name.startsWith(p))) {
      await rm(path.join(dir, name), { force: true });
      removed.push(name);
    }
  }
  await removeState(stateFileFor(input.temp));
  return { removed };
}

/** True while anything of this job is still in the folder (a transfer aborted a moment ago can write again). */
export async function hasJobFiles(input: TempFilesInput): Promise<boolean> {
  const dir = input.tempDir ?? path.dirname(input.temp);
  const job = path.basename(input.temp).replace(/\.part$/, "");
  const prefixes = [`${job}.seg.`, `${job}.part.`, `${job}.frame.`];
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.some((n) => n === path.basename(input.temp) || n === `${job}.state.json` || prefixes.some((p) => n.startsWith(p)));
}
