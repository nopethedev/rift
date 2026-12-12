/**
 * A waiting row inside a real host download: the page is stuck and only a person can click it.
 *
 * The sidecar keeps the same browser page open. This module holds the waiting row on the server (so a page reload shows it
 * again), carries the frame, the host, the page and the time left, and forwards the owner's click into that page.
 * The state is in memory only, like the calibration session; the row itself lives in the database.
 */
import "server-only";
import { HttpError } from "@/server/api";
import { readPoint, type CalibrationPoint } from "./calibration";
import { webdlConfig } from "./config";

export const HANDOFF_DEFAULT_SECONDS = 120;
export const HANDOFF_MIN_SECONDS = 30;
export const HANDOFF_MAX_SECONDS = 600;

/**
 * How long the owner gets to click: the admin setting `WEB_DL_HANDOFF_SECONDS` (database value wins over the env value),
 * default 120 s, clamped 30..600.
 */
export function handoffSeconds(): number {
  const raw = webdlConfig().handoffSeconds;
  if (!Number.isFinite(raw) || raw <= 0) return HANDOFF_DEFAULT_SECONDS;
  return Math.min(HANDOFF_MAX_SECONDS, Math.max(HANDOFF_MIN_SECONDS, Math.round(raw)));
}

export interface HandoffView {
  jobId: string;
  host: string;
  pageUrl: string;
  purpose: "challenge" | "extract";
  /** Seconds left to act, whole seconds, never below 0. */
  secondsLeft: number;
  state: "waiting" | "cleared" | "failed" | "timeout";
  /** One plain line for the row. */
  note: string;
  /** The live page as a JPEG (base64) with the URL it shows. */
  frame: { data: string; url: string } | null;
  /** How long the clear took, once it cleared. */
  seconds: number | null;
}

export interface HandoffHandle {
  /** The page is open and waits: the row shows the panel. */
  offer(): void;
  /** The first frame of the paused page. */
  ready(frame: { data: string; url: string }): void;
  /** The owner's click went into the browser. */
  clicked(): void;
  /** That click did not clear the page. */
  rejected(reason: string): void;
  /** It cleared: how many seconds it took. */
  cleared(seconds: number): void;
  /** It will not clear: the row fails with this line. */
  failed(reason: string): void;
  /** The browser is gone: nothing more will arrive. */
  close(): void;
  view(): HandoffView;
  /** The last point the owner sent, if any (the caller saves it as a calibration). */
  lastPoint(): CalibrationPoint | null;
}

interface Entry {
  jobId: string;
  host: string;
  pageUrl: string;
  purpose: "challenge" | "extract";
  deadline: number;
  startedAt: number;
  state: HandoffView["state"];
  note: string;
  frame: { data: string; url: string } | null;
  seconds: number | null;
  point: CalibrationPoint | null;
  sendClick: ((point: { x: number; y: number }) => void) | null;
  closed: boolean;
}

const MAX_ENTRIES = 20;
const entries = new Map<string, Entry>();

const secondsLeft = (e: Entry) => (e.state === "waiting" ? Math.max(0, Math.round((e.deadline - Date.now()) / 1000)) : 0);

function toView(e: Entry): HandoffView {
  return {
    jobId: e.jobId,
    host: e.host,
    pageUrl: e.pageUrl,
    purpose: e.purpose,
    secondsLeft: secondsLeft(e),
    state: e.state,
    note: e.note,
    frame: e.frame,
    seconds: e.seconds,
  };
}

/** Put a new entry at the front and keep the map small. */
function keep(e: Entry): void {
  entries.delete(e.jobId);
  entries.set(e.jobId, e);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function openHandoff(input: {
  jobId: string;
  host: string;
  pageUrl: string;
  purpose: "challenge" | "extract";
  seconds: number;
  sendClick: (point: { x: number; y: number }) => void;
}): HandoffHandle {
  const entry: Entry = {
    jobId: input.jobId,
    host: input.host,
    pageUrl: input.pageUrl,
    purpose: input.purpose,
    deadline: Date.now() + Math.max(1, input.seconds) * 1000,
    startedAt: Date.now(),
    state: "waiting",
    note: "waiting for your click",
    frame: null,
    seconds: null,
    point: null,
    sendClick: input.sendClick,
    closed: false,
  };
  keep(entry);
  const mine = (): Entry | undefined => (entries.get(entry.jobId) === entry && !entry.closed ? entry : undefined);
  return {
    offer() {
      entry.state = "waiting";
      entry.note = "waiting for your click";
    },
    ready(frame) {
      entry.frame = frame;
    },
    clicked() {
      if (mine()) entry.note = "your click went into the browser: checking the page";
    },
    rejected(reason) {
      if (!mine()) return;
      entry.note = reason || "the page did not clear after that click";
    },
    cleared(seconds) {
      if (!mine()) return;
      entry.state = "cleared";
      entry.seconds = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds)) : null;
      entry.note = `cleared by hand after ${entry.seconds ?? 0} s`;
    },
    failed(reason) {
      if (!mine()) return;
      entry.state = "timeout";
      entry.note = reason;
    },
    close() {
      entry.closed = true;
      entry.sendClick = null;
      if (entry.state === "waiting") {
        entry.state = "failed";
        entry.note = "no click came";
      }
    },
    view() {
      return toView(entry);
    },
    lastPoint() {
      return entry.point;
    },
  };
}

/** The newest handoff for this job, even after it ended (the page shows what happened). */
export function handoffFor(jobId: string): HandoffView | null {
  const e = entries.get(jobId);
  if (!e) return null;
  // A waiting entry past its deadline forwards nothing: the sidecar is about to say so itself.
  if (e.state === "waiting" && secondsLeft(e) <= 0) {
    e.state = "timeout";
    e.note = "no click came";
    e.sendClick = null;
  }
  return toView(e);
}

/** The row of every wait still open in this process (for a list view). */
export const handoffJobIds = (): string[] => [...entries.keys()];

/**
 * The owner's click on the frame of a waiting row. The point is checked here, then forwarded into the live page as a
 * fraction of the frame. Nothing is applied when no wait is open for that job.
 */
export function clickHandoff(
  jobId: string,
  input: { x: number; y: number; width: number; height: number },
): HandoffView {
  const e = entries.get(jobId);
  if (!e || e.state !== "waiting" || !e.sendClick) throw new HttpError(409, "this row is not waiting for a click");
  if (secondsLeft(e) <= 0) {
    e.state = "timeout";
    e.note = "no click came";
    e.sendClick = null;
    throw new HttpError(409, "the time to click ran out");
  }
  const point = readPoint(input);
  console.log(
    `[webdl] handoff click: ${point.x.toFixed(3)} x, ${point.y.toFixed(3)} y of ${point.width}x${point.height} on ${e.pageUrl}`,
  );
  e.point = point;
  e.sendClick({ x: point.x, y: point.y });
  e.note = "your click went into the browser: checking the page";
  return toView(e);
}

/** Drop every entry (tests, shutdown). */
export function clearHandoffs(): void {
  entries.clear();
}
