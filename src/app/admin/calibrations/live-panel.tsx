"use client";
import { useState } from "react";
import { Crosshair, Square } from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { framePoint } from "../test/frame-text";

/**
 * The live page the owner can open at any time, with his tap on it.
 *
 * It is the same panel on `/admin/calibrations` and inside a host row on `/admin/downloads`: the page as the browser shows
 * it, one tap to place the click, one button to send it, and a stop button. No hover, no drag: it works on a phone.
 */
export interface CalibrationView {
  active: boolean;
  host: string | null;
  pageUrl: string | null;
  downloadId: string | null;
  pageFrom: "download" | "calibration" | "url" | null;
  purpose: "challenge" | "extract" | null;
  waiting: boolean;
  clicked: boolean;
  frame: { data: string; url: string } | null;
  outcome: "running" | "saved" | "failed" | "stopped" | null;
  note: string | null;
  error: string | null;
  saved: { pattern: string; purpose: string; x: number; y: number } | null;
}

/** What a click is for, in plain words. The same words the server uses, so the page and the row never disagree. */
export const purposeWords = (purpose: string | null | undefined): string =>
  purpose === "extract" ? "start the video" : "get past the captcha";

/** Where the page came from, in plain words. */
export const pageFromWords = (from: CalibrationView["pageFrom"]): string =>
  from === "download" ? "the page of that row" : from === "calibration" ? "the page of a saved click" : "the page you named";

export function LivePage({
  view,
  sending,
  onSend,
  onStop,
}: {
  view: CalibrationView;
  sending?: boolean;
  onSend: (point: { x: number; y: number; width: number; height: number }) => Promise<void> | void;
  onStop: () => Promise<void> | void;
}) {
  const [point, setPoint] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  const tap = (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const { x, y } = framePoint(e.clientX, e.clientY, rect);
    setPoint({ x, y, width: Math.round(rect.width), height: Math.round(rect.height) });
  };

  return (
    <div className="space-y-2 rounded-xl border border-line bg-black/40 p-3">
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <Badge tone="accent">{view.host ?? "calibrate"}</Badge>
        {view.purpose ? <Badge tone="amber">{purposeWords(view.purpose)}</Badge> : null}
        <span className="truncate" title={view.pageUrl ?? ""}>{view.pageUrl ?? ""}</span>
      </p>
      <p className="break-words text-xs text-muted">
        Click to save: <span className="text-white/80">{purposeWords(view.purpose)}</span>. Page: {pageFromWords(view.pageFrom)}.
      </p>
      {view.note ? <p className="text-xs text-amber-200">{view.note}</p> : null}
      {view.frame ? (
        <div className="relative w-full overflow-hidden rounded-lg border border-line bg-black">
          <img
            alt="The host page in the browser"
            src={`data:image/jpeg;base64,${view.frame.data}`}
            onClick={tap}
            className="block w-full touch-manipulation select-none"
          />
          {point && (
            <span
              aria-hidden
              style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }}
              className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-300 bg-amber-300/30"
            />
          )}
        </div>
      ) : (
        <p className="text-xs text-muted">The browser is opening the page…</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button className="flex-1" onClick={() => point && onSend(point)} loading={sending} disabled={!point || !view.active}>
          {point ? "Save this click" : "Tap the frame where the click goes"}
        </Button>
        <Button variant="secondary" onClick={() => onStop()} disabled={!view.active} title="Close the live page">
          <Square className="size-4" /> Stop
        </Button>
      </div>
      <p className="text-xs text-muted">
        The click goes into the live browser first. It is saved for this host and page only when the page then carries on.
      </p>
      {view.error ? <p role="alert" className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-300">{view.error}</p> : null}
      {view.saved ? (
        <p className="rounded-lg bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          Saved for <span className="font-mono">{view.saved.pattern}</span> · {purposeWords(view.saved.purpose)}
        </p>
      ) : null}
    </div>
  );
}

/** The small button that opens the live page for one host, with the host adapter named. */
export function CalibrateButton({
  onClick,
  loading,
  title = "Open this host page and save a click on it",
}: {
  onClick: () => void;
  loading?: boolean;
  title?: string;
}) {
  return (
    <Button size="sm" variant="secondary" onClick={onClick} loading={loading} title={title}>
      <Crosshair className="size-4" /> Calibrate
    </Button>
  );
}
