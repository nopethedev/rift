// How subtitles look, chosen in the player and remembered on this device, and the timing correction per subtitle track.
import { readPrefs, savePrefs } from "./player-prefs";

export interface SubtitleStyle {
  /** Text size in percent of the normal size. */
  size: number;
  /** Distance between the text and the bottom edge of the picture, in percent of the picture's height. */
  height: number;
  color: "white" | "yellow" | "cyan" | "green";
  background: "none" | "dim" | "solid";
}

export const DEFAULT_STYLE: SubtitleStyle = { size: 100, height: 8, color: "white", background: "dim" };
export const SIZES = [60, 80, 100, 125, 150, 175, 200];
export const HEIGHTS = [0, 4, 8, 12, 16, 20, 25, 30, 40, 50, 60, 70, 80];
export const COLORS: { id: SubtitleStyle["color"]; label: string; css: string }[] = [
  { id: "white", label: "White", css: "#ffffff" },
  { id: "yellow", label: "Yellow", css: "#ffe45c" },
  { id: "cyan", label: "Cyan", css: "#7fe9ff" },
  { id: "green", label: "Green", css: "#8dff9a" },
];
export const BACKGROUNDS: { id: SubtitleStyle["background"]; label: string }[] = [
  { id: "none", label: "Outline" },
  { id: "dim", label: "Dim" },
  { id: "solid", label: "Black" },
];

/** Whatever is stored, the result is a style the settings can show. */
export function cleanStyle(v: unknown): SubtitleStyle {
  const s = (v && typeof v === "object" ? v : {}) as Partial<SubtitleStyle>;
  return {
    size: SIZES.includes(s.size!) ? s.size! : DEFAULT_STYLE.size,
    height: HEIGHTS.includes(s.height!) ? s.height! : DEFAULT_STYLE.height,
    color: COLORS.some((c) => c.id === s.color) ? s.color! : DEFAULT_STYLE.color,
    background: BACKGROUNDS.some((b) => b.id === s.background) ? s.background! : DEFAULT_STYLE.background,
  };
}
export const readStyle = () => cleanStyle(readPrefs().subtitleStyle);
export const saveStyle = (s: SubtitleStyle) => savePrefs({ subtitleStyle: s });

/** The next value up or down a list of steps (stays at the ends). */
export function step(list: number[], value: number, dir: 1 | -1): number {
  return list[Math.min(list.length - 1, Math.max(0, list.indexOf(value) + dir))];
}

export interface Rect { left: number; top: number; width: number; height: number }
/** Where the picture is inside the player: a film rarely has the shape of the screen, the rest is black bars. */
export function pictureRect(boxW: number, boxH: number, videoW: number, videoH: number): Rect {
  if (!videoW || !videoH || !boxW || !boxH) return { left: 0, top: 0, width: boxW, height: boxH };
  const k = Math.min(boxW / videoW, boxH / videoH);
  const width = videoW * k, height = videoH * k;
  return { left: (boxW - width) / 2, top: (boxH - height) / 2, width, height };
}

/** Text size in px. A wide film gets the same size as a 16:9 one; small windows and phones stay readable. */
export function fontPx(pic: Rect, boxH: number, size: number): number {
  const base = Math.max(16, 0.048 * Math.min(boxH, (pic.width * 9) / 16));
  return Math.round(base * size) / 100;
}

/** Distance from the bottom of the player in px; `covered` is the part hidden by the controls right now. */
export function bottomPx(pic: Rect, boxH: number, height: number, covered: number): number {
  return Math.round(Math.max(boxH - pic.top - pic.height + (pic.height * height) / 100, covered));
}

/* ---- timing: a subtitle made for another release can be early or late ---- */

const DELAY_KEY = "rift.player.delay";
const KEEP = 60; // tracks remembered
const MAX_DELAY = 60;
const delays = (): [string, number][] => {
  try { const v = JSON.parse(localStorage.getItem(DELAY_KEY) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
};
export const cleanDelay = (s: number) => (Number.isFinite(s) ? Math.round(Math.min(MAX_DELAY, Math.max(-MAX_DELAY, s)) * 4) / 4 : 0);
export function readDelay(trackId: string): number { return cleanDelay(Number(delays().find(([id]) => id === trackId)?.[1] ?? 0)); }
export function saveDelay(trackId: string, secs: number) {
  const rest = delays().filter(([id]) => id !== trackId);
  try { localStorage.setItem(DELAY_KEY, JSON.stringify((secs ? [[trackId, secs] as [string, number], ...rest] : rest).slice(0, KEEP))); } catch { /* private mode */ }
}
/** "+0.5 s" = the text comes half a second later. */
export const delayLabel = (s: number) => (s ? `${s > 0 ? "+" : "−"}${Math.abs(s)} s` : "0 s");

interface TimedCue { startTime: number; endTime: number }
const original = new WeakMap<object, [number, number]>();
/** Move all cues of a loaded track. Always counts from the file's own times, so it can be called again and again. */
export function shiftCues(cues: ArrayLike<TimedCue> | null | undefined, delay: number) {
  // A copy: the browser re-sorts its list while the times change. Moving later starts at the end, so the order never changes.
  const list = Array.from(cues ?? []);
  if (delay > 0) list.reverse();
  for (const c of list) {
    let at = original.get(c);
    if (!at) { if (!delay) continue; at = [c.startTime, c.endTime]; original.set(c, at); }
    const start = at[0] + delay, end = at[1] + delay;
    if (c.startTime !== start) c.startTime = start;
    if (c.endTime !== end) c.endTime = end;
  }
}
