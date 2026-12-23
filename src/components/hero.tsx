"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import { Check, Info, Library, Play, Plus, TrendingUp } from "lucide-react";
import { type CardItem, tmdbImg } from "@/lib/types";
import { cardHref, playHref } from "@/lib/links";
import { useApp } from "./providers";
import { useDetails } from "./use-details";

/**
 * The featured banner: a rounded card rotating through what's trending. Wide screens show the backdrop with the text on
 * the left; phones show the poster, with the neighbouring titles peeking in from the sides (swipe to move).
 */
export function Hero({ items, label = "Trending this week" }: { items: CardItem[]; label?: string }) {
  const [i, setI] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false); // rotating would remove the selected button and lose the selection
  const touch = useRef<number | null>(null);
  const paused = hovered || focused;
  const { inList, toggleList } = useApp();
  useEffect(() => {
    if (paused || items.length < 2) return;
    const t = setInterval(() => setI((n) => (n + 1) % items.length), 9000);
    return () => clearInterval(t);
  }, [paused, items.length, i]);
  const it = items[i] ?? items[0];
  const d = useDetails(it ?? { type: "movie", tmdbId: null }, !!it);
  if (!it) return null;
  const play = playHref(it);
  const saved = inList(it);
  const wide = tmdbImg(it.backdropPath, "original");
  const tall = tmdbImg(it.posterPath, "w780") ?? wide;
  const move = (dir: 1 | -1) => setI((n) => (n + dir + items.length) % items.length);
  const meta = [d?.genres?.[0], it.year, d?.certification, d?.seasons ? `${d.seasons} season${d.seasons > 1 ? "s" : ""}` : null].filter(Boolean);

  return (
    <header
      data-hero
      className="relative px-5 pb-4 pt-[4.5rem] sm:px-8 sm:pt-20 lg:px-12"
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onFocus={(e) => setFocused(e.target.matches(":focus-visible"))} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
      onTouchStart={(e) => { touch.current = e.touches[0].clientX; }}
      onTouchEnd={(e) => {
        const dx = touch.current === null ? 0 : e.changedTouches[0].clientX - touch.current;
        touch.current = null;
        if (items.length > 1 && Math.abs(dx) > 50) move(dx < 0 ? 1 : -1);
      }}
    >
      {items.length > 1 && ([-1, 1] as const).map((dir) => {
        const x = items[(i + dir + items.length) % items.length];
        const src = tmdbImg(x.posterPath, "w342");
        return (
          <button key={dir} tabIndex={-1} aria-label={`Show ${x.title}`} onClick={() => move(dir)} className={`absolute bottom-10 top-28 w-3 overflow-hidden opacity-60 sm:w-5 md:hidden ${dir < 0 ? "left-0 rounded-r-xl" : "right-0 rounded-l-xl"}`}>
            {src && <img src={src} alt="" className="size-full object-cover" />}
          </button>
        );
      })}

      <div className="relative h-[min(68svh,34rem)] min-h-[25rem] overflow-hidden rounded-2xl bg-surface shadow-[0_30px_80px_-30px_rgba(0,0,0,0.9)] ring-1 ring-white/10 md:h-[calc(100svh-17rem)] md:max-h-[46rem] md:min-h-[27rem]">
        <AnimatePresence mode="sync">
          <motion.div key={it.key} initial={{ opacity: 0, scale: 1.04 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.9 }} className="absolute inset-0">
            {tall && (
              <picture>
                {wide && <source media="(min-width: 768px)" srcSet={wide} />}
                <img src={tall} alt="" className="size-full object-cover object-top" />
              </picture>
            )}
          </motion.div>
        </AnimatePresence>
        <div className="absolute inset-0 hidden bg-gradient-to-r from-black/85 via-black/35 to-transparent md:block" />
        <div className="absolute inset-x-0 bottom-0 h-4/5 bg-gradient-to-t from-black/95 via-black/50 to-transparent md:h-1/2 md:from-black/70 md:via-transparent" />

        <div className="absolute inset-0 flex items-end overflow-hidden p-4 sm:p-8 lg:p-10">
          <AnimatePresence mode="wait">
            <motion.div key={it.key} initial={{ opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.4 }} className="w-full max-w-xl space-y-3 text-center md:text-left">
              <p className="text-[11px] font-bold uppercase tracking-[0.3em] text-white/70">{it.type === "tv" ? "Series" : "Film"}</p>
              <h1 className="line-clamp-3 text-balance break-words text-3xl font-extrabold leading-[1.05] tracking-tight drop-shadow-lg sm:text-4xl lg:text-5xl [@media(min-height:850px)]:lg:text-6xl">{it.title}</h1>
              <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm font-semibold text-white/80 md:justify-start">
                {it.rating ? <span className="text-emerald-400">{Math.round(it.rating * 10)}% match</span> : null}
                {meta.map((m, n) => <span key={n} className="flex items-center gap-2">{(n > 0 || !!it.rating) && <span className="text-white/40">•</span>}{m}</span>)}
              </div>
              {it.overview && <p className="line-clamp-2 text-sm text-white/80 drop-shadow sm:text-base">{it.overview}</p>}
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1 md:justify-start">
                {play && (
                  <Link href={play} data-autofocus className="inline-flex items-center gap-2 rounded-full bg-white px-6 py-2.5 font-bold text-black transition hover:bg-white/85"><Play className="size-5 fill-black" /> Play</Link>
                )}
                <Link href={cardHref(it)} data-autofocus={play ? undefined : true} className={`inline-flex items-center gap-2 rounded-full px-5 py-2.5 font-bold transition ${play ? "bg-white/20 backdrop-blur hover:bg-white/30" : "bg-white text-black hover:bg-white/85"}`}><Info className="size-5" /> More info</Link>
                <button onClick={() => toggleList(it)} aria-label={saved ? "Remove from My List" : "Add to My List"} className="flex size-11 items-center justify-center rounded-full bg-white/20 backdrop-blur transition hover:bg-white/30">
                  {saved ? <Check className="size-5" /> : <Plus className="size-5" />}
                </button>
              </div>
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="pointer-events-none absolute right-3 top-3 md:bottom-6 md:right-6 md:top-auto">
          <span className="flex items-center gap-1.5 rounded-md bg-black/60 px-2.5 py-1.5 text-xs font-semibold backdrop-blur">
            {it.available ? <><Library className="size-3.5 text-accent" /> In your library</> : <><TrendingUp className="size-3.5 text-accent" /> {label}</>}
          </span>
        </div>
      </div>
      {items.length > 1 && (
        <div className="mt-1 flex justify-center gap-1.5 md:justify-end">
          {items.map((x, n) => (
            <button key={x.key} tabIndex={-1} aria-label={`Show ${x.title}`} onClick={() => setI(n)} className="group/dot py-2"><span className={`block h-1 rounded-full transition-all ${n === i ? "w-7 bg-white" : "w-3 bg-white/25 group-hover/dot:bg-white/60"}`} /></button>
          ))}
        </div>
      )}
    </header>
  );
}
