/**
 * Where one on-demand player request starts.
 *
 * The player owns a plain `<video>` element on the range endpoint. When the user pauses, the browser drops its request,
 * and when the user presses play again it may ask again with no Range header at all. That request must continue at the
 * byte the player stopped at, never at byte 0: a pause is not a new playback. A seek sends a Range header, so it starts
 * at the byte it asked for.
 *
 * The host link behind the bytes lives for five minutes (the same TTL as the link cache). When it is older than that, or
 * the host refused it, it is resolved again once: the bytes are the same file, so the cached ranges stay valid.
 */

/** The host-link cache lifetime, kept equal to `ttlFor("link")` in cache.ts. */
export const LINK_TTL_MS = 5 * 60_000;

export interface PlaybackState {
  /** The byte after the last one sent to the player: the offset a pause resumes at. Null before the first request. */
  lastByte: number | null;
  /** When the host link in use was resolved (ms since epoch). */
  resolvedAt: number;
  /** The host refused the current link (401, 403 or 410): it must be resolved again. */
  stale?: boolean;
}

export interface PlaybackPlan {
  start: number;
  end: number;
  status: 200 | 206;
  /** This request continues a paused playback: no Range header, and the stored offset was used. */
  resumed: boolean;
  /** The host link must be resolved again before the bytes are fetched. */
  reResolve: boolean;
}

/** `bytes=start-end`, `bytes=start-`; null when the header is absent or not one range. */
export function singleRange(header: string | null): { start: number; end: number | null } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] === "" ? null : Number(m[2]);
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== null && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

/**
 * The byte window this request needs. Null means "not a range this endpoint can serve" (the caller answers 416, or 409
 * when the size is still unknown).
 */
export function planPlayback(input: {
  range: string | null;
  total: number;
  state: PlaybackState;
  chunk: number;
  /** Tests pass a clock. */
  now?: number;
  linkTtlMs?: number;
}): PlaybackPlan | null {
  const { range, total, state, chunk } = input;
  if (total <= 0) return null;
  const asked = singleRange(range);
  if (range && !asked) return null;
  const stored = state.lastByte === null ? 0 : Math.max(0, Math.min(state.lastByte, total - 1));
  const start = asked ? asked.start : stored;
  if (start >= total) return null;
  const end =
    asked && asked.end !== null
      ? Math.min(asked.end, total - 1)
      : Math.min(total - 1, start + Math.max(1, chunk) - 1);
  const now = input.now ?? Date.now();
  const ttl = input.linkTtlMs ?? LINK_TTL_MS;
  return {
    start,
    end,
    status: start === 0 && end === total - 1 ? 200 : 206,
    resumed: !asked && start > 0,
    reResolve: !!state.stale || now - state.resolvedAt >= ttl,
  };
}

/** A host answer that means the link itself is dead, not the player's request. */
export const refusedLink = (e: unknown): boolean =>
  /HTTP (401|403|410)\b/.test(e instanceof Error ? e.message : String(e));
