/**
 * The words the test page uses about a browser frame, as plain functions so the page and the tests agree.
 *
 * A step with no picture must say `no frame yet` in plain text: an empty box tells the admin nothing. A screenshot the
 * browser could not take says `frame capture failed: <reason>`, never a blank panel.
 */

export const NO_FRAME = "no frame yet";

/** `frame capture failed: <reason>` — the one line for a shot that did not work. */
export function frameErrorLine(reason: string | null | undefined): string {
  const why = (reason ?? "").trim() || "unknown reason";
  return `frame capture failed: ${why}`;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The click on the frame as a fraction of the picture. A frame shown at 531 px and the same frame at 1280 px give the
 * same number, so a click lands on the same pixel of the page after any scaling.
 */
export function framePoint(clientX: number, clientY: number, rect: Rect): { x: number; y: number } {
  const x = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  const y = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}

/** What the live panel says when it has no picture to show. */
export function panelFrameText(o: {
  running: boolean;
  activeTitle: string | null;
  activeOpensBrowser: boolean;
  /** The reason the last shot of this step failed, when there is one. */
  reason?: string | null;
}): string {
  if (o.reason) return frameErrorLine(o.reason);
  if (o.activeTitle && !o.activeOpensBrowser) return `${NO_FRAME} — this step opens no browser.`;
  if (o.activeTitle) return o.running ? `${NO_FRAME} — the browser is starting.` : `${NO_FRAME} — this step ended before a picture arrived.`;
  return o.running ? `${NO_FRAME} — the browser has not sent one yet.` : `${NO_FRAME} — the last run left none.`;
}

/** What one step says under its title about its own frame. */
export function stepFrameText(o: {
  hasFrame: boolean;
  /** The reason the shot failed, when it did. */
  error?: string | null;
  state: "pending" | "running" | "pass" | "fail" | "info";
  opensBrowser: boolean;
}): string {
  if (o.hasFrame) return "browser seen in the panel";
  if (o.error) return frameErrorLine(o.error);
  if (o.state === "pending") return "nothing to show yet";
  if (o.state === "running" && o.opensBrowser) return `${NO_FRAME} — the browser is starting.`;
  // A step that ends without a picture either kept no browser (a cache hit) or had none to open.
  return `${NO_FRAME} — this step opened no browser.`;
}
