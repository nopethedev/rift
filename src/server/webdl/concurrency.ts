/**
 * Small helpers for the test-mode table: a bounded worker pool and the one-line run summary. Pure on purpose (no
 * timers, no browser), so the limits and the counts are tested without any timing race.
 */
import type { ServerTry } from "./selftest";

/** `WEB_DL_TEST_CONCURRENCY`, default 3, never above 4 or below 1. */
export const testConcurrency = (raw: string | undefined = process.env.WEB_DL_TEST_CONCURRENCY): number => {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 3;
  return Math.min(4, n);
};

export type Settled<R> = { ok: true; value: R } | { ok: false; error: string };

/**
 * Run `worker` for every item with at most `limit` in flight. Results keep the input order. A worker that throws does
 * not stop the others: its slot is marked and the rest continue.
 */
export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<Settled<R>>> {
  const results: Array<Settled<R>> = new Array(items.length);
  const cap = Math.max(1, Math.min(items.length, Math.floor(limit) || 1));
  let next = 0;
  const lane = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await worker(items[index], index) };
      } catch (e) {
        results[index] = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
  };
  await Promise.all(Array.from({ length: cap }, () => lane()));
  return results;
}

const NOT_REACHED = "not reached:";

/**
 * Drop the clearance tag, the request URL and keep the first clause, so equal failures group together: two rows stopped
 * by the same stop are one reason, not one reason per host link.
 */
export function reasonKey(reason: string): string {
  const text = reason
    .replace(/\s*\(request: [^)]*\)\s*$/, "")
    .replace(/^(with|no) clearance · /, "")
    .trim();
  const first = text.split(/ · |\. /)[0].trim().replace(/\.$/, "");
  // Keep the whole line on one screen at 1280 px: the page shows it as a single line under the run.
  return first.length > 60 ? `${first.slice(0, 57)}…` : first;
}

/**
 * One line: total, resolved, failed, not reached, then each distinct reason with its count. Counted from the row state,
 * so a pending or running row is never reported as a failure.
 */
export function summarizeRows(rows: Pick<ServerTry, "outcome" | "reason">[], total: number): string {
  const resolved = rows.filter((r) => r.outcome === "resolved").length;
  const failed = rows.filter((r) => r.outcome === "failed").length;
  const notReached = Math.max(0, total - resolved - failed);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.outcome !== "failed") continue;
    const key = reasonKey(row.reason);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const reasons = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([reason, n]) => `${reason} (${n})`)
    .join("; ");
  const head = `${total} row(s) · ${resolved} resolved · ${failed} failed · ${notReached} not reached`;
  return reasons ? `${head} · reasons: ${reasons}` : `${head} · no failure reasons`;
}

/** The text a row has while it waits for a free slot. A pending row must not claim the run stopped. */
export const waitingReason = (): string => "waiting: this row has not started yet";

/**
 * The text a row gets when the challenge on that host stayed unsolved and the run stopped trying it. One clear reason for
 * every row of that host, instead of the same doomed attempt for each server.
 */
export const stoppedByChallengeReason = (where: string, sentence: string): string =>
  `${NOT_REACHED} ${where} could not pass the challenge (${sentence}), so this row was not tried`;

/** The text a row gets when the run ended before it could start. */
export const notReachedReason = (): string => `${NOT_REACHED} the run stopped before this row got a browser`;
