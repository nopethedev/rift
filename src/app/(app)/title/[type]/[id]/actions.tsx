"use client";
import { useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import { Check, Clapperboard, Home, Play, Plus, X, Zap } from "lucide-react";
import type { CardItem } from "@/lib/types";
import { isLowPowerDevice, trailerEmbedUrl } from "@/lib/trailer-policy";
import { useApp } from "@/components/providers";
import { usePageVisible, useTrailerEnv } from "@/components/use-trailer";

/** A not-in-library episode row: starts an on-demand stream when the server allows it for this account. */
export function OnDemandEpisode({ tmdbId, season, episode, children }: { tmdbId: number; season: number; episode: number; children: React.ReactNode }) {
  const { onDemand, playOnDemand } = useApp();
  if (!onDemand) return <div className="flex items-center gap-3 p-3 opacity-55">{children}</div>;
  return (
    <div
      role="button" tabIndex={0} data-focusable aria-label={`Play episode ${episode}`}
      onClick={() => playOnDemand({ type: "tv", tmdbId }, season, episode)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playOnDemand({ type: "tv", tmdbId }, season, episode); } }}
      className="group flex cursor-pointer items-center gap-3 p-3 transition hover:bg-white/5"
    >
      {children}
    </div>
  );
}

export function TitleActions({ card, playHref, playLabel, trailerKey, stream }: { card: CardItem; playHref: string | null; playLabel: string; trailerKey: string | null; resumeFraction: number | null; stream?: { season: number; episode: number } }) {
  const { inList, toggleList, onDemand, playOnDemand } = useApp();
  const [trailer, setTrailer] = useState(false);
  const env = useTrailerEnv();
  const pageVisible = usePageVisible();
  const lowPower = isLowPowerDevice(env);
  const saved = inList(card);
  const button = "flex min-w-18 flex-col items-center justify-center gap-1 rounded-2xl px-3 py-2 text-[11px] font-semibold leading-none transition md:min-w-0 md:flex-row md:gap-2 md:rounded-full md:py-3 md:text-base";
  const primary = `${button} bg-white text-black hover:bg-white/85 md:px-8`;
  const secondary = `${button} hover:bg-white/10 md:bg-white/15 md:px-6 md:backdrop-blur md:hover:bg-white/25`;
  return (
    <>
      {/* Phones: one floating pill of icons with labels. Wider screens: ordinary buttons. */}
      <div className="mx-auto flex w-fit max-w-full items-stretch justify-center gap-1 rounded-3xl border border-white/10 bg-black/55 p-1.5 shadow-2xl backdrop-blur-xl md:mx-0 md:w-auto md:flex-wrap md:items-center md:justify-start md:gap-3 md:border-0 md:bg-transparent md:p-0 md:shadow-none md:backdrop-blur-none">
        {playHref && (
          <Link href={playHref} data-autofocus className={primary}><Play className="size-5 fill-current" /> {playLabel}</Link>
        )}
        {!playHref && onDemand && card.tmdbId && (
          <button onClick={() => playOnDemand(card, stream?.season, stream?.episode)} data-autofocus className={primary}>
            <Play className="size-5 fill-current" /> {card.type === "tv" && stream ? `Play S${stream.season}:E${stream.episode}` : "Play"}
            <span title="Streams on demand" className="hidden rounded bg-black/10 p-0.5 md:inline"><Zap className="size-3.5" /></span>
          </button>
        )}
        {trailerKey && (
          <button onClick={() => setTrailer(true)} className={secondary}><Clapperboard className="size-5" /> Trailer</button>
        )}
        <button onClick={() => toggleList(card)} className={secondary}>
          {saved ? <Check className="size-5" /> : <Plus className="size-5" />} My List
        </button>
      </div>
      <AnimatePresence>
        {trailer && trailerKey && pageVisible && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 p-4" onClick={() => setTrailer(false)}>
            <div className="relative aspect-video w-full max-w-4xl overflow-hidden rounded-xl bg-black shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <iframe
                title="Trailer"
                className="size-full"
                allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
                src={trailerEmbedUrl(trailerKey, { lowPower })}
              />
              <button onClick={() => setTrailer(false)} aria-label="Close trailer" className="absolute right-3 top-3 rounded-full bg-black/70 p-2 hover:bg-black"><X className="size-5" /></button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

/** Phones: the page's own sections as a floating bar (in place of the app's tabs), like the streaming apps do. */
export function TitleTabs({ sections }: { sections: { id: string; label: string }[] }) {
  return (
    <nav aria-label="On this page" className="glass fixed inset-x-3 bottom-[max(0.6rem,env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-md items-center justify-around rounded-full border border-white/10 p-1 text-sm font-semibold shadow-2xl md:hidden">
      <Link href="/" aria-label="Home" className="rounded-full p-2.5 text-white/70"><Home className="size-5" /></Link>
      {sections.map((x) => (
        <button key={x.id} onClick={() => document.getElementById(x.id)?.scrollIntoView({ behavior: "smooth" })} className="rounded-full px-3 py-2.5 text-white/80 active:bg-white/15">{x.label}</button>
      ))}
    </nav>
  );
}
