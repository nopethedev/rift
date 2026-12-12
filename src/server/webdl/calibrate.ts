/**
 * A live calibration session: the same host page in the same browser, paused, with a frame for the admin.
 *
 * The owner clicks the caption tick box (purpose `challenge`) or the element that makes the player ask for the video
 * (purpose `extract`). The page sends the point as a fraction of the frame; the server clicks it in the live Camoufox
 * session and the run continues. When the click worked, the point is saved for that host and page pattern, and later runs
 * apply it automatically.
 *
 * One session at a time, admin only, in memory only. The frame is never written to disk.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { HttpError } from "@/server/api";
import { findAdapter } from "./hosts";
import { startCaptureSession, type CaptureSession } from "./engine";
import {
  readPoint,
  saveCalibration,
  type CalibrationPoint,
  type CalibrationPurpose,
  type SavedCalibration,
} from "./calibration";
import { assertPublicUrl } from "./resolve";

export interface CalibrationView {
  active: boolean;
  /** The host page this session opened, and what the click is for. */
  host: string | null;
  pageUrl: string | null;
  purpose: CalibrationPurpose | null;
  /** The browser is paused and waits for the admin's click. */
  waiting: boolean;
  /** The admin's click went into the browser. */
  clicked: boolean;
  /** Last frame (base64 JPEG) and the page URL it shows. */
  frame: { data: string; url: string } | null;
  /** `running`, `saved`, `failed` or `stopped`. */
  outcome: "running" | "saved" | "failed" | "stopped" | null;
  /** One plain line: what happened. */
  note: string | null;
  error: string | null;
  /** The calibration this session saved (only when the click worked). */
  saved: SavedCalibration | null;
}

interface Session {
  id: string;
  host: string;
  pageUrl: string;
  purpose: CalibrationPurpose;
  startedAt: number;
  waiting: boolean;
  clicked: boolean;
  point: CalibrationPoint | null;
  frame: { data: string; url: string } | null;
  outcome: CalibrationView["outcome"];
  note: string | null;
  error: string | null;
  saved: SavedCalibration | null;
  capture: CaptureSession | null;
  done: Promise<void> | null;
}

let session: Session | null = null;

const idle = (): CalibrationView => ({
  active: false,
  host: null,
  pageUrl: null,
  purpose: null,
  waiting: false,
  clicked: false,
  frame: null,
  outcome: null,
  note: null,
  error: null,
  saved: null,
});

export function calibrationView(): CalibrationView {
  if (!session) return idle();
  return {
    // `active` means a browser is open and paused: a finished session stays readable, but nothing is running.
    active: session.outcome === "running",
    host: session.host,
    pageUrl: session.pageUrl,
    purpose: session.purpose,
    waiting: session.waiting,
    clicked: session.clicked,
    frame: session.frame,
    outcome: session.outcome,
    note: session.note,
    error: session.error,
    saved: session.saved,
  };
}

export const isCalibrationRunning = (): boolean => !!session && session.outcome === "running";

/**
 * Open the page for this host and pause where the owner's click is needed. The host must be the adapter that really
 * handles this page: a calibration is never made for a different host.
 */
export function startCalibration(input: {
  host: string;
  pageUrl: string;
  purpose: CalibrationPurpose;
  role?: "ADMIN" | "USER";
  timeoutMs?: number;
  /** TEST ONLY: accept a page on 127.0.0.1/localhost, for the in-repo fixture host. Production never sets it. */
  allowLocalHosts?: boolean;
}): CalibrationView {
  if ((input.role ?? "ADMIN") !== "ADMIN") throw new HttpError(403, "Admin only");
  if (isCalibrationRunning()) throw new HttpError(409, "a calibration is already running");
  assertPublicUrl(input.pageUrl, { allowLocalHosts: input.allowLocalHosts });
  const adapter = findAdapter(input.pageUrl);
  if (!adapter) throw new HttpError(400, `No host adapter handles ${new URL(input.pageUrl).hostname}.`);
  if (adapter.id !== input.host) {
    throw new HttpError(400, `This page belongs to ${adapter.label}, not ${input.host}.`);
  }
  const next: Session = {
    id: randomUUID(),
    host: adapter.id,
    pageUrl: input.pageUrl,
    purpose: input.purpose,
    startedAt: Date.now(),
    waiting: false,
    clicked: false,
    point: null,
    frame: null,
    outcome: "running",
    note: "opening the page in the browser",
    error: null,
    saved: null,
    capture: null,
    done: null,
  };
  session = next;
  const capture = startCaptureSession({
    pageUrl: input.pageUrl,
    host: adapter.id,
    clickText: adapter.clickText,
    settleMs: adapter.settleMs,
    frames: true,
    calibrate: input.purpose,
    timeoutMs: input.timeoutMs ?? 180_000,
    attempts: 1,
    onFrame: (f) => {
      next.frame = f;
    },
    onCalibrate: (e) => {
      next.waiting = e.phase === "waiting";
      if (e.phase === "waiting") next.note = `the browser is paused: click the ${input.purpose === "challenge" ? "captcha tick box" : "element that starts the video"} on the frame`;
      if (e.phase === "clicked") next.note = "the click went into the browser: the run continues";
      if (e.phase === "rejected") next.error = e.reason || "the click point was outside the frame";
      if (e.phase === "timeout") next.note = "no click arrived, so the session ended";
    },
  });
  next.capture = capture;
  next.done = capture.result
    .then(async (result) => {
      const worked = input.purpose === "challenge" ? result.challengeInfo?.how !== "unsolved" && result.challenge !== "unsolved" : result.requests.length > 0;
      if (next.point && worked) {
        next.saved = await saveCalibration({ host: adapter.id, url: input.pageUrl, purpose: input.purpose, point: next.point });
        next.outcome = "saved";
        next.note = `saved the click for ${next.saved.pattern} (${input.purpose})`;
      } else {
        next.outcome = "failed";
        next.note = next.point
          ? `the click did not ${input.purpose === "challenge" ? "clear the challenge" : "start the video"}, so nothing was saved`
          : "no click was taken, so nothing was saved";
      }
    })
    .catch((e: unknown) => {
      next.outcome = "failed";
      next.error = e instanceof Error ? e.message : String(e);
      next.note = "the browser session ended";
    })
    .finally(() => {
      next.waiting = false;
    });
  return calibrationView();
}

/** The owner's click on the frame. The point is checked before it reaches the browser. */
export function clickCalibration(input: { x: number; y: number; width: number; height: number }): CalibrationView {
  const s = session;
  if (!s || s.outcome !== "running") throw new HttpError(409, "no calibration is running");
  const point = readPoint(input);
  // One line in the log: the fraction the page sent, and the frame it was measured on.
  console.log(
    `[webdl] calibration click: ${point.x.toFixed(3)} x, ${point.y.toFixed(3)} y of ${point.width}x${point.height} on ${s.pageUrl}`,
  );
  s.point = point;
  s.clicked = true;
  s.waiting = false;
  s.capture?.click({ x: point.x, y: point.y });
  s.note = "the click went into the browser: the run continues";
  return calibrationView();
}

export function stopCalibration(): CalibrationView {
  const s = session;
  if (!s) return idle();
  if (s.outcome === "running") {
    s.outcome = "stopped";
    s.note = "stopped by the admin";
    s.capture?.stop();
  }
  s.waiting = false;
  return calibrationView();
}

/** Tests only: forget the session in memory. */
export function resetCalibrationSession(): void {
  session = null;
}
