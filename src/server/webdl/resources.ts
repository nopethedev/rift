/**
 * The size of the box the browser must fit in, checked before the first browser starts.
 *
 * A headed Chromium browser under Xvfb dies with SIGKILL on a small container: either the memory limit is too low for one browser,
 * or `/dev/shm` is the Docker default of 64 MB. Both look the same from the outside ("the browser did not finish", "exited
 * without a result"), so the downloader reads the real numbers first and fails the row at once with the fix.
 */
import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";

export interface BoxSize {
  /** The container's memory limit in MB, or null when it cannot be read. */
  memoryMb: number | null;
  /** The size of `/dev/shm` in MB, or null when it cannot be read. */
  shmMb: number | null;
}

/** `memory.max` (cgroup v2), else `memory.limit_in_bytes` (v1), else the machine's total memory. */
function memoryLimitMb(): number | null {
  const read = (file: string): number | null => {
    try {
      const raw = readFileSync(file, "utf8").trim();
      if (!/^\d+$/.test(raw)) return null;
      const n = Number(raw);
      // cgroup v1 writes a huge sentinel for "no limit".
      return Number.isFinite(n) && n > 0 && n < 2 ** 52 ? Math.floor(n / 1_048_576) : null;
    } catch {
      return null;
    }
  };
  const limit = read("/sys/fs/cgroup/memory.max") ?? read("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  if (limit) return limit;
  const total = os.totalmem();
  return total > 0 ? Math.floor(total / 1_048_576) : null;
}

function shmSizeMb(): number | null {
  try {
    const s = statfsSync("/dev/shm");
    const total = s.bsize * s.blocks;
    return total > 0 ? Math.floor(total / 1_048_576) : null;
  } catch {
    return null;
  }
}

export function readBoxSize(): BoxSize {
  return { memoryMb: memoryLimitMb(), shmMb: shmSizeMb() };
}

export interface BrowserNeed {
  memoryMb: number;
  shmMb: number;
}

/**
 * What one browser needs: a headed Chromium browser about 1.2 GB and 512 MB of shm, a headless one less. Only the headed browser
 * needs the large `/dev/shm`: that is the case the owner hit, and a headless browser in a 64 MB shm still runs.
 */
export const browserNeed = (headless: boolean): BrowserNeed =>
  headless ? { memoryMb: 1024, shmMb: 0 } : { memoryMb: 1536, shmMb: 512 };

/** The whole sentence a too-small box gets, or null when the box can hold a browser. */
export function boxProblem(size: BoxSize, headless: boolean): string | null {
  const need = browserNeed(headless);
  const lowMemory = size.memoryMb !== null && size.memoryMb < need.memoryMb;
  // `/dev/shm` is checked for the headed browser that needs it; a headless browser runs in the Docker default.
  const lowShm = need.shmMb > 0 && size.shmMb !== null && size.shmMb < need.shmMb;
  if (!lowMemory && !lowShm) return null;
  const memory = size.memoryMb === null ? "unknown" : String(size.memoryMb);
  const shm = size.shmMb === null ? "unknown" : String(size.shmMb);
  const kind = headless ? "headless" : "headed";
  const gb = (need.memoryMb / 1024).toFixed(1).replace(/\.0$/, "");
  return (
    `container too small: memory ${memory} MB, /dev/shm ${shm} MB — a ${kind} browser needs about ${gb} GB and --shm-size=1g. ` +
    `Run with --shm-size=1g --memory=2g`
  );
}

/** One line for a status panel: what the box has, and the problem when there is one. */
export function boxSummary(size: BoxSize, headless: boolean): string {
  const problem = boxProblem(size, headless);
  if (problem) return problem;
  return `memory ${size.memoryMb ?? "unknown"} MB · /dev/shm ${size.shmMb ?? "unknown"} MB · enough for one ${headless ? "headless" : "headed"} browser`;
}
