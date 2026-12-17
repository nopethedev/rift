/**
 * The waiting line for host downloads, plus the rules the manager and the panel share. Pure on purpose: no database, no
 * files, no timers, so the order and the slot release are tested directly.
 */

/** `WEB_DL_MAX_JOBS`, default 2. Anything unreadable falls back to the default, never to 0. */
export const maxJobsFrom = (raw: string | undefined = process.env.WEB_DL_MAX_JOBS): number => {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : 2;
};

/**
 * `WEB_DL_BROWSER_CONCURRENCY`, default 1, never above 4. How many rows may hold a browser at the same time: a second
 * A headed Chromium browser on a small box is the fastest way to get both killed for memory.
 */
export const browserConcurrencyFrom = (raw: string | undefined = process.env.WEB_DL_BROWSER_CONCURRENCY): number => {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? Math.min(4, n) : 1;
};

/** A row in one of these states is the same job; starting the page again returns it instead of a second copy. */
export const isReusableStatus = (status: string): boolean => status === "queued" || status === "downloading" || status === "metadata";

/** Simple FIFO with a fixed number of slots. One job per id. */
export class JobQueue {
  private waiting: string[] = [];
  private running = new Set<string>();

  constructor(private limit: number) {}

  get size(): number {
    return this.running.size;
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  get waitingIds(): string[] {
    return [...this.waiting];
  }

  get limitValue(): number {
    return this.limit;
  }

  /** Change the number of slots (the admin setting was saved). Rows already waiting keep their place in line. */
  setLimit(limit: number): void {
    this.limit = Math.max(1, Math.floor(limit));
  }

  has(id: string): boolean {
    return this.running.has(id) || this.waiting.includes(id);
  }

  /** Take a slot now (returns true) or wait in line (returns false). A known id is not added twice. */
  add(id: string): boolean {
    if (this.has(id)) return this.running.has(id);
    if (this.running.size < this.limit) {
      this.running.add(id);
      return true;
    }
    this.waiting.push(id);
    return false;
  }

  /** Where a waiting id sits in line, 1-based; 0 when it is not waiting. */
  position(id: string): number {
    return this.waiting.indexOf(id) + 1;
  }

  /** A slot became free: return the next id in creation order, or null when the line is empty. */
  next(): string | null {
    if (this.running.size >= this.limit) return null;
    const id = this.waiting.shift();
    if (!id) return null;
    this.running.add(id);
    return id;
  }

  /** Start a waiting id early (resume, retry) even when it is not first in line. */
  promote(id: string): boolean {
    const at = this.waiting.indexOf(id);
    if (at < 0) return false;
    this.waiting.splice(at, 1);
    this.running.add(id);
    return true;
  }

  finish(id: string): void {
    this.running.delete(id);
  }

  remove(id: string): void {
    this.running.delete(id);
    const at = this.waiting.indexOf(id);
    if (at >= 0) this.waiting.splice(at, 1);
  }
}

export interface SweepInput {
  rows: { id: string; status: string }[];
  /** State files found in the temp folder. */
  states: { jobId: string; temp: string }[];
  /** Ids with a live transfer right now (always empty at boot, kept for the retry path). */
  live?: string[];
}

export interface SweepPlan {
  /** Rows left in an active status with nothing to continue: marked `interrupted` for the panel. */
  interrupt: string[];
  /** State files with no matching row: deleted, with their segments. */
  orphanStates: string[];
  /** Rows that have a state file: the durable resume continues them. */
  resumable: string[];
  /** State files whose row ended already (done or failed): deleted, they cannot continue anything. */
  staleStates: string[];
}

/** Boot sweep: nothing may stay `downloading` without a transfer, and no state file may outlive its row. */
export function planSweep(input: SweepInput): SweepPlan {
  const live = new Set(input.live ?? []);
  const rowIds = new Set(input.rows.map((r) => r.id));
  const stateIds = new Set(input.states.map((s) => s.jobId));
  const plan: SweepPlan = { interrupt: [], orphanStates: [], resumable: [], staleStates: [] };
  for (const s of input.states) if (!rowIds.has(s.jobId)) plan.orphanStates.push(s.temp);
  const statusById = new Map(input.rows.map((r) => [r.id, r.status]));
  for (const s of input.states) {
    if (rowIds.has(s.jobId) && !isReusableStatus(statusById.get(s.jobId) ?? "")) plan.staleStates.push(s.temp);
  }
  for (const row of input.rows) {
    if (stateIds.has(row.id)) {
      if (!live.has(row.id) && isReusableStatus(row.status)) plan.resumable.push(row.id);
      continue;
    }
    if (!live.has(row.id) && isReusableStatus(row.status)) plan.interrupt.push(row.id);
  }
  return plan;
}

/** What the downloads panel needs for one host row, with the speed the manager measured (bytes per second). */
export function hostPanelState(row: { status: string; progress: number }, speed: number): {
  label: string;
  percent: number;
  speed: number;
  needsResume: boolean;
  canCancel: boolean;
} {
  const percent = Math.max(0, Math.min(1, row.progress));
  const canCancel = isReusableStatus(row.status) || row.status === "paused";
  const needsResume = row.status === "interrupted";
  const mbps = Math.max(0, speed);
  const label =
    row.status === "queued"
      ? "queued"
      : row.status === "downloading" || row.status === "metadata"
        ? "running"
        : row.status === "interrupted"
          ? "interrupted"
          : row.status === "imported" || row.status === "completed"
            ? "done"
            : row.status === "error"
              ? "failed"
              : row.status;
  return { label, percent, speed: mbps, needsResume, canCancel };
}
