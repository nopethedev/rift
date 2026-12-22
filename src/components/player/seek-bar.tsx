"use client";
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";

export const fmt = (s: number) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/**
 * The seek bar. While it is dragged only the bar moves (`onScrub`); the video jumps once, when it is let go (`onSeek`).
 * Seeking on every step of a drag made each one wait for data that the next step threw away.
 */
export function SeekBar({ time, duration, buffered, touch, onScrub, onSeek }: { time: number; duration: number; buffered: number; touch: boolean; onScrub: (t: number) => void; onSeek: (t: number) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const to = useRef<number | null>(null);
  const seekRef = useRef(onSeek);
  useEffect(() => { seekRef.current = onSeek; });

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const commit = () => {
      if (to.current === null) return;
      const t = to.current;
      to.current = null;
      setScrubbing(false);
      seekRef.current(t);
    };
    // React's onChange is the browser's "input" (every step). "change" comes once, when the thumb is let go, and also for
    // keys like Home / Page Up. The pointer events cover a browser that leaves "change" out because React set the value.
    const soon = () => setTimeout(commit, 0);
    el.addEventListener("change", commit);
    window.addEventListener("pointerup", soon);
    window.addEventListener("touchend", soon);
    return () => { el.removeEventListener("change", commit); window.removeEventListener("pointerup", soon); window.removeEventListener("touchend", soon); };
  }, []);

  const at = (t: number) => (duration ? Math.min(1, Math.max(0, t / duration)) : 0);
  const pos = at(time);
  // Skips glide to their place, a drag sticks to the finger.
  const move = scrubbing ? undefined : "transform 150ms ease-out";
  return (
    <div
      className="group relative mb-1 h-5 cursor-pointer pointer-coarse:h-9 sm:mb-2"
      onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const x = Math.min(r.width, Math.max(0, e.clientX - r.left)); setHover({ x, t: (x / r.width) * duration }); }}
      onMouseLeave={() => setHover(null)}
    >
      <div className={clsx("absolute inset-x-0 top-1/2 -translate-y-1/2 overflow-hidden rounded-full bg-white/25 transition-[height] group-hover:h-1.5 group-focus-within:h-2", scrubbing ? "h-2" : "h-1")}>
        <div className="absolute inset-0 origin-left bg-white/35" style={{ transform: `scaleX(${at(Math.max(buffered, time))})` }} />
        <div className="absolute inset-0 origin-left bg-gradient-to-r from-accent to-accent-dark" data-seek-fill style={{ transform: `scaleX(${pos})`, transition: move }} />
      </div>
      <div className={clsx("pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow", scrubbing ? "scale-150" : clsx("group-hover:scale-100 group-focus-within:scale-125", touch ? "scale-110" : "scale-0"))} style={{ left: `${pos * 100}%`, transition: scrubbing ? "scale 150ms" : "left 150ms ease-out, scale 150ms" }} />
      <input
        ref={input} type="range" min={0} max={duration || 1} step={0.1} value={time} aria-label="Seek" aria-valuetext={`${fmt(time)} of ${fmt(duration)}`}
        onChange={(e) => { to.current = Number(e.target.value); setScrubbing(true); onScrub(to.current); }}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      />
      {(scrubbing || hover) && (
        <span data-seek-time className={clsx("pointer-events-none absolute -translate-x-1/2 rounded bg-black/85 px-2 tabular-nums", scrubbing ? "-top-9 py-1 text-sm font-semibold" : "-top-7 py-0.5 text-xs")} style={{ left: scrubbing ? `clamp(1.75rem, ${pos * 100}%, calc(100% - 1.75rem))` : hover!.x }}>{fmt(scrubbing ? time : hover!.t)}</span>
      )}
    </div>
  );
}
