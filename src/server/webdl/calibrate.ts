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
import { db } from "@/server/db";
import { findAdapter } from "./hosts";
import { lastPageForHost, pageUrlFromMagnet, type HostPage, type HostPageDeps } from "./calibrate-page";
import { aimSentence, type ChallengeAim } from "./types";
import { startCaptureSession, type CaptureSession } from "./engine";
import {
  readPoint,
  saveCalibration,
  SOURCE_CALIBRATION_HOST,
  type CalibrationPoint,
  type CalibrationPurpose,
  type SavedCalibration,
} from "./calibration";
import { handoffSeconds } from "./handoff";
import { isSourcePage, sourcePageUrl } from "./sources/page";
import { assertPublicUrl } from "./resolve";

/**
 * What one live calibration session is for: the host name the point is saved under, and how the page is handled.
 *
 * The source page (`primesrc.me/api/v1/l?key=…`) is a target like any other, but it is not a video host: no adapter
 * handles it. It is saved under `source`, and its own `/l` pattern keeps it apart from every host page.
 */
export interface CalibrationTarget {
  host: string;
  clickText: string[];
  settleMs: number;
  /** The page is the source endpoint, not a video host page. */
  sourcePage: boolean;
}

/**
 * The target for one page, or a plain 400 when the page is neither a source page nor a page the named host adapter
 * handles. Pure: the same rule runs in the route, in a test and in the live session.
 */
export function calibrationTarget(input: {
  host: string;
  pageUrl: string;
  allowLocalHosts?: boolean;
}): CalibrationTarget {
  if (isSourcePage(input.pageUrl)) {
    // The source page is a JSON endpoint behind Cloudflare: there is no player to click, only the challenge box.
    return { host: SOURCE_CALIBRATION_HOST, clickText: [], settleMs: 1500, sourcePage: true };
  }
  const adapter = findAdapter(input.pageUrl);
  if (!adapter) throw new HttpError(400, `No host adapter handles ${new URL(input.pageUrl).hostname}.`);
  if (input.host && adapter.id !== input.host) {
    throw new HttpError(400, `This page belongs to ${adapter.label}, not ${input.host}.`);
  }
  return {
    host: adapter.id,
    clickText: adapter.clickText ?? [],
    settleMs: adapter.settleMs ?? 4000,
    sourcePage: false,
  };
}

export interface CalibrationView {
  active: boolean;
  /** The host page this session opened, and what the click is for. */
  host: string | null;
  pageUrl: string | null;
  /** The download row the owner started this from, when he did (`/admin/downloads`). */
  downloadId: string | null;
  /** Which record the page came from: a row, a saved click, or a URL he typed. */
  pageFrom: HostPage["from"] | "url" | null;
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
  /**
   * The last click attempt the browser made on its own, in one line: the aim point, where the pointer was, and what the
   * page said was under it. Null until an attempt goes down, so the panel says nothing rather than something made up.
   */
  aim: string | null;
  /** The calibration this session saved (only when the click worked). */
  saved: SavedCalibration | null;
}

interface Session {
  id: string;
  host: string;
  pageUrl: string;
  downloadId: string | null;
  pageFrom: HostPage["from"] | "url";
  purpose: CalibrationPurpose;
  startedAt: number;
  waiting: boolean;
  clicked: boolean;
  /** The page cleared on the browser's own click, not on one of the admin's: nothing of his is saved then. */
  browserClicked: boolean;
  point: CalibrationPoint | null;
  frame: { data: string; url: string } | null;
  outcome: CalibrationView["outcome"];
  note: string | null;
  error: string | null;
  aim: string | null;
  saved: SavedCalibration | null;
  capture: CaptureSession | null;
  done: Promise<void> | null;
}

let session: Session | null = null;

const idle = (): CalibrationView => ({
  active: false,
  host: null,
  pageUrl: null,
  downloadId: null,
  pageFrom: null,
  purpose: null,
  waiting: false,
  clicked: false,
  frame: null,
  outcome: null,
  note: null,
  error: null,
  aim: null,
  saved: null,
});

export function calibrationView(): CalibrationView {
  if (!session) return idle();
  return {
    // `active` means a browser is open and paused: a finished session stays readable, but nothing is running.
    active: session.outcome === "running",
    host: session.host,
    pageUrl: session.pageUrl,
    downloadId: session.downloadId,
    pageFrom: session.pageFrom,
    purpose: session.purpose,
    waiting: session.waiting,
    clicked: session.clicked,
    frame: session.frame,
    outcome: session.outcome,
    note: session.note,
    error: session.error,
    aim: session.aim,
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
  /** The row the owner started this from, when he did. */
  downloadId?: string | null;
  /** Which record the page came from, for the one line the page shows. */
  pageFrom?: HostPage["from"] | "url";
  role?: "ADMIN" | "USER";
  timeoutMs?: number;
  /** TEST ONLY: accept a page on 127.0.0.1/localhost, for the in-repo fixture host. Production never sets it. */
  allowLocalHosts?: boolean;
}): CalibrationView {
  if ((input.role ?? "ADMIN") !== "ADMIN") throw new HttpError(403, "Admin only");
  if (isCalibrationRunning()) throw new HttpError(409, "a calibration is already running");
  assertPublicUrl(input.pageUrl, { allowLocalHosts: input.allowLocalHosts });
  const target = calibrationTarget(input);
  const next: Session = {
    id: randomUUID(),
    host: target.host,
    pageUrl: input.pageUrl,
    downloadId: input.downloadId ?? null,
    pageFrom: input.pageFrom ?? "url",
    purpose: input.purpose,
    startedAt: Date.now(),
    waiting: false,
    clicked: false,
    browserClicked: false,
    point: null,
    frame: null,
    outcome: "running",
    note: "opening the page in the browser",
    error: null,
    aim: null,
    saved: null,
    capture: null,
    done: null,
  };
  session = next;
  const capture = startCaptureSession({
    pageUrl: input.pageUrl,
    host: target.host,
    clickText: target.clickText,
    settleMs: target.settleMs,
    frames: true,
    calibrate: input.purpose,
    // The page stays open for the owner this long after the session ends: the sidecar is told, and the kill switch adds
    // the same time to its budget, so the page is never closed under his hand.
    handoffMs: handoffSeconds() * 1000,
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
      if (e.phase === "browser") next.browserClicked = true;
      // A real click on the shared screen (VNC): the page cleared, and the press the page saw is the spot to keep. It is
      // saved exactly like the admin's own frame click, so the next run presses there without him.
      if (e.phase === "clicked" && e.source === "vnc" && e.point) {
        next.point = e.point;
        next.clicked = true;
        next.note = "a real click on the shared screen cleared the page: saving that spot for this host";
        console.log(
          `[webdl] calibration ${next.id}: VNC click at ${e.point.x.toFixed(3)} x, ${e.point.y.toFixed(3)} y of the page`,
        );
      }
    },
    // The browser clicks the tick box on its own every few seconds while the admin decides. Each attempt is one line:
    // where it aimed, where the pointer really was, and what was under it. The panel shows the last one.
    onChallenge: (info: { note: string; aim?: ChallengeAim }) => {
      const sentence = aimSentence(info.aim);
      if (!sentence) return;
      const which = info.aim?.n ? `attempt ${info.aim.n} — ` : "";
      next.aim = `${which}${sentence}`;
      console.log(`[webdl] calibration ${next.id}: ${next.aim}`);
    },
  });
  next.capture = capture;
  next.done = capture.result
    .then(async (result) => {
      const worked = input.purpose === "challenge" ? result.challengeInfo?.how !== "unsolved" && result.challenge !== "unsolved" : result.requests.length > 0;
      if (next.point && worked && !next.browserClicked) {
        next.saved = await saveCalibration({ host: target.host, url: input.pageUrl, purpose: input.purpose, point: next.point });
        next.outcome = "saved";
        next.note = `saved the click for ${next.saved.pattern} (${input.purpose})`;
      } else if (input.purpose === "challenge" && worked) {
        // The page cleared on the browser's own click: no point of the admin's went in, so nothing is saved in his name.
        // The late box is the case that matters: the spinner turned into a tick box while he was still looking.
        const late = /appeared/i.test(result.challengeInfo?.note ?? "");
        next.outcome = "failed";
        next.note = late
          ? "the browser clicked the tick box itself: it appeared late on the spinner page, so no point was saved — click the box yourself to save it"
          : "the browser cleared the page with its own click: no point was saved";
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

/**
 * Open a live page for a host without typing a URL: the owner picks the host and the purpose, and Rift finds the page.
 *
 * With a download id the row's own page is opened, whatever state that row is in (done, failed, waiting, running), so the
 * owner can calibrate right after a row failed. Without one, the page comes from the newest row of that host, else from the
 * newest saved click for it, else the call says no page is known yet. One session at a time, admin only, and the host
 * adapter check of `startCalibration` still applies.
 */
export async function startCalibrationForHost(input: {
  host: string;
  purpose: CalibrationPurpose;
  downloadId?: string | null;
  role?: "ADMIN" | "USER";
  timeoutMs?: number;
  /** TEST ONLY: accept a page on 127.0.0.1/localhost, for the in-repo fixture host. Production never sets it. */
  allowLocalHosts?: boolean;
  /** TEST ONLY: replace the database lookups. */
  deps?: Partial<HostPageDeps>;
}): Promise<CalibrationView> {
  if ((input.role ?? "ADMIN") !== "ADMIN") throw new HttpError(403, "Admin only");
  if (isCalibrationRunning()) throw new HttpError(409, "a calibration is already running");
  let host = (input.host ?? "").trim();
  let page: HostPage | null = null;
  if (input.downloadId) {
    const row = await db.download.findUnique({ where: { id: input.downloadId }, select: { magnet: true } });
    if (!row) throw new HttpError(404, "no such download row");
    const pageUrl = pageUrlFromMagnet(row.magnet);
    if (!pageUrl) throw new HttpError(400, "that row is not a host page: it has no page URL saved");
    const adapter = findAdapter(pageUrl);
    if (!adapter) throw new HttpError(400, `No host adapter handles ${new URL(pageUrl).hostname}.`);
    if (!host) host = adapter.id;
    page = { pageUrl, host: adapter.id, from: "download" };
  } else if (host === SOURCE_CALIBRATION_HOST) {
    // The source page belongs to no host row: the key Rift saw last is the page, and the owner can paste the link on
    // `/admin/test` when he has one.
    const pageUrl = sourcePageUrl("");
    if (!pageUrl) {
      throw new HttpError(400, "No source page is known yet: run one source row, or paste the full /l link on /admin/test.");
    }
    page = { pageUrl, host: SOURCE_CALIBRATION_HOST, from: "calibration" };
  } else {
    page = await lastPageForHost(host, input.deps);
  }
  if (!page) {
    throw new HttpError(
      400,
      `No page is known for ${host} yet: run one host download of ${host} first, then you can calibrate it any time.`,
    );
  }
  return startCalibration({
    host,
    pageUrl: page.pageUrl,
    purpose: input.purpose,
    downloadId: input.downloadId ?? null,
    pageFrom: page.from,
    role: input.role,
    timeoutMs: input.timeoutMs,
    allowLocalHosts: input.allowLocalHosts,
  });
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
