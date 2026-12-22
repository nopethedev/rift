"use client";
import { memo, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Minus, Plus, X } from "lucide-react";
import {
  BACKGROUNDS, COLORS, DEFAULT_STYLE, HEIGHTS, SIZES, type SubtitleStyle, bottomPx, cleanDelay, delayLabel, fontPx, pictureRect, shiftCues, step,
} from "@/lib/subtitle-style";

const OUTLINE = "0 0 0.12em #000, 0 0 0.12em #000, 0.06em 0.06em 0.1em #000, -0.05em -0.05em 0.08em #000";

/** A file can pin a line to the top of the picture (signs, or text that would cover something below). */
const pinnedTop = (c: VTTCue) => typeof c.line === "number" && c.line >= 0 && (c.snapToLines ? c.line < 5 : c.line < 40);

/**
 * Draws the subtitles. The browser only does the timing: its own text sits at the very bottom edge of the player (in the
 * black bars, behind the controls) and can't be moved the same way in every browser.
 */
export const SubtitleLayer = memo(function SubtitleLayer({ video, index, trackKey, delay, style, covered, preview }: {
  video: React.RefObject<HTMLVideoElement | null>;
  /** Which <track> of the video, -1 = none. */
  index: number;
  /** Changes when that <track> is replaced (new AI cues). */
  trackKey: string;
  delay: number;
  style: SubtitleStyle;
  /** Height in px at the bottom that the controls cover right now. */
  covered: number;
  /** Settings are open: show a sample while nobody speaks. */
  preview: boolean;
}) {
  const top = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const [empty, setEmpty] = useState(true);
  const [size, setSize] = useState({ w: 0, h: 0, vw: 0, vh: 0 });

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const measure = () => setSize((o) => {
      const n = { w: v.clientWidth, h: v.clientHeight, vw: v.videoWidth, vh: v.videoHeight };
      return o.w === n.w && o.h === n.h && o.vw === n.vw && o.vh === n.vh ? o : n;
    });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(v);
    v.addEventListener("loadedmetadata", measure);
    v.addEventListener("resize", measure);
    return () => { ro.disconnect(); v.removeEventListener("loadedmetadata", measure); v.removeEventListener("resize", measure); };
  }, [video]);

  const delayRef = useRef(delay);
  useEffect(() => {
    const v = video.current;
    const el = index >= 0 ? v?.querySelectorAll("track")[index] : undefined;
    const draw = () => {
      const cues = Array.from(el?.track.activeCues ?? []) as VTTCue[];
      const fill = (box: HTMLDivElement | null, list: VTTCue[]) => box?.replaceChildren(...list.map((c) => {
        const line = document.createElement("div"), text = document.createElement("span");
        text.append(c.getCueAsHTML());
        line.append(text);
        return line;
      }));
      fill(top.current, cues.filter(pinnedTop));
      fill(bottom.current, cues.filter((c) => !pinnedTop(c)));
      setEmpty(!cues.length);
    };
    // Every other track off; this one only does the timing, except in the iPhone's own full screen, where our text can't be.
    let native = false;
    const modes = () => v?.querySelectorAll("track").forEach((t) => { const m = t !== el ? "disabled" : native ? "showing" : "hidden"; if (t.track.mode !== m) t.track.mode = m; });
    const loaded = () => { shiftCues(el?.track.cues, delayRef.current); draw(); };
    const enter = () => { native = true; modes(); }, leave = () => { native = false; modes(); };
    modes();
    if (!el || el.readyState === HTMLTrackElement.LOADED) loaded(); // a track that is still loading keeps the current text on screen
    el?.addEventListener("load", loaded);
    el?.track.addEventListener("cuechange", draw);
    v?.textTracks.addEventListener("addtrack", modes);
    v?.addEventListener("webkitbeginfullscreen", enter);
    v?.addEventListener("webkitendfullscreen", leave);
    return () => {
      el?.removeEventListener("load", loaded);
      el?.track.removeEventListener("cuechange", draw);
      v?.textTracks.removeEventListener("addtrack", modes);
      v?.removeEventListener("webkitbeginfullscreen", enter);
      v?.removeEventListener("webkitendfullscreen", leave);
    };
  }, [video, index, trackKey]);

  useEffect(() => {
    if (delayRef.current === delay) return;
    delayRef.current = delay;
    if (index >= 0) shiftCues(video.current?.querySelectorAll("track")[index]?.track.cues, delay);
  }, [video, index, delay]);

  const pic = pictureRect(size.w, size.h, size.vw, size.vh);
  if (preview && size.w < 640) pic.top = 0; // upright phone: the player moves the picture up, out of the way of the settings
  const look = {
    fontSize: fontPx(pic, size.h, style.size),
    color: COLORS.find((c) => c.id === style.color)?.css,
    textShadow: style.background === "none" ? OUTLINE : undefined,
    ["--sub-bg" as string]: style.background === "none" ? "transparent" : style.background === "dim" ? "rgba(0,0,0,.6)" : "#000",
  };
  const box = "rift-subs pointer-events-none absolute inset-x-0 z-[1] mx-auto w-[88%] text-center font-medium";
  return (
    <>
      <div ref={top} data-subs="top" className={box} style={{ ...look, top: pic.top + pic.height * 0.06 }} />
      <div data-subs="bottom" className={clsx(box, "bottom-0 transition-transform duration-200 ease-out")} style={{ ...look, transform: `translateY(-${bottomPx(pic, size.h, style.height, covered)}px)` }}>
        <div ref={bottom} />
        {preview && empty && <div><span>Subtitles will look like this</span></div>}
      </div>
    </>
  );
});

/** Look and timing of the subtitles; every change shows at once on the video behind it. */
export function SubtitleSettings({ style, onStyle, delay, onDelay, onClose }: {
  style: SubtitleStyle; onStyle: (s: SubtitleStyle) => void;
  /** null = no track selected, so there is nothing to time. */
  delay: number | null; onDelay: (s: number) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { panel.current?.querySelector<HTMLElement>("[data-first]")?.focus(); }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const isBack = ["Escape", "BrowserBack", "GoBack", "XF86Back", "Backspace"].includes(e.key) || e.keyCode === 10009 || e.keyCode === 461;
      if (!isBack) return;
      e.preventDefault(); e.stopImmediatePropagation(); // closes the panel, not the film
      onClose();
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [onClose]);
  const set = (p: Partial<SubtitleStyle>) => onStyle({ ...style, ...p });
  const changed = (Object.keys(DEFAULT_STYLE) as (keyof SubtitleStyle)[]).some((k) => style[k] !== DEFAULT_STYLE[k]) || !!delay;

  return (
    <div ref={panel} role="dialog" aria-modal="true" aria-label="Subtitle settings" data-player-ui onClick={(e) => e.stopPropagation()}
      className="glass absolute inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 max-h-[calc(100dvh-1.5rem)] overflow-y-auto rounded-2xl border border-white/10 p-4 text-sm shadow-2xl sm:inset-x-auto sm:bottom-auto sm:right-[max(1rem,env(safe-area-inset-right))] sm:top-4 sm:w-80">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-semibold">Subtitle settings</h2>
        <button onClick={onClose} aria-label="Close" className="-mr-1.5 rounded-full p-1.5 text-white/70 hover:bg-white/15 hover:text-white"><X className="size-5" /></button>
      </div>
      <Stepper label="Size" value={`${style.size}%`} first
        less={{ label: "Smaller", off: style.size === SIZES[0], run: () => set({ size: step(SIZES, style.size, -1) }) }}
        more={{ label: "Bigger", off: style.size === SIZES.at(-1), run: () => set({ size: step(SIZES, style.size, 1) }) }} />
      <Stepper label="Height" value={`${style.height}%`}
        less={{ label: "Lower", off: style.height === HEIGHTS[0], run: () => set({ height: step(HEIGHTS, style.height, -1) }) }}
        more={{ label: "Higher", off: style.height === HEIGHTS.at(-1), run: () => set({ height: step(HEIGHTS, style.height, 1) }) }} />
      {delay !== null && (
        <Stepper label="Timing" value={delayLabel(delay)}
          less={{ label: "Show earlier", run: () => onDelay(cleanDelay(delay - 0.25)) }}
          more={{ label: "Show later", run: () => onDelay(cleanDelay(delay + 0.25)) }} />
      )}
      <Row label="Colour">
        {COLORS.map((c) => (
          <button key={c.id} onClick={() => set({ color: c.id })} aria-label={c.label} title={c.label} aria-pressed={style.color === c.id} className="flex size-9 items-center justify-center rounded-full hover:bg-white/10">
            <span className={clsx("size-6 rounded-full", style.color === c.id && "ring-2 ring-accent ring-offset-2 ring-offset-[#181824]")} style={{ background: c.css }} />
          </button>
        ))}
      </Row>
      <Row label="Background">
        {BACKGROUNDS.map((b) => (
          <button key={b.id} onClick={() => set({ background: b.id })} aria-pressed={style.background === b.id} className={clsx("rounded-lg px-2.5 py-1.5", style.background === b.id ? "bg-accent font-semibold" : "text-white/75 hover:bg-white/10")}>{b.label}</button>
        ))}
      </Row>
      <p className="mt-1 text-xs text-white/50">{delay !== null ? "Timing is kept for this subtitle only. " : ""}The look is used for everything you watch on this device.</p>
      <button disabled={!changed} onClick={() => { onStyle(DEFAULT_STYLE); if (delay) onDelay(0); }} className="mt-2 w-full rounded-lg border border-white/15 py-2 hover:bg-white/10 disabled:opacity-40">Reset</button>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex min-h-11 items-center justify-between gap-3"><span className="text-white/75">{label}</span><div className="flex items-center gap-1">{children}</div></div>;
}

interface Press { label: string; off?: boolean; run: () => void }
function Stepper({ label, value, less, more, first }: { label: string; value: string; less: Press; more: Press; first?: boolean }) {
  // aria-disabled, not disabled: a disabled button would drop the focus of a remote at the last step.
  const btn = (p: Press, icon: React.ReactNode, start?: boolean) => (
    <button onClick={() => { if (!p.off) p.run(); }} aria-label={p.label} title={p.label} aria-disabled={p.off} data-first={start || undefined} className={clsx("flex size-9 items-center justify-center rounded-full bg-white/10", p.off ? "opacity-35" : "hover:bg-white/20")}>{icon}</button>
  );
  return (
    <Row label={label}>
      {btn(less, <Minus className="size-4" />)}
      <span className="w-16 text-center tabular-nums" aria-live="polite">{value}</span>
      {btn(more, <Plus className="size-4" />, first)}
    </Row>
  );
}
