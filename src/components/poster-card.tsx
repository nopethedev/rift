"use client";
import { memo, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Check, Library, Play, Plus, X, Zap } from "lucide-react";
import { type CardItem, fmtDuration, tmdbImg } from "@/lib/types";
import { cardHref, playHref } from "@/lib/links";
import { useApp } from "./providers";
import { Badge, ProgressBar } from "./ui";
import { shouldMountTrailer, trailerEmbedUrl } from "@/lib/trailer-policy";
import { useDetails } from "./use-details";
import { useInView, usePageVisible, useTrailerEnv } from "./use-trailer";

/** How long a card is pointed at, or selected with the remote, before it opens. Longer than a held key's repeat. */
const HOVER_DELAY_MS = 350;
const FOCUS_DELAY_MS = 220;
/** The trailer waits a little longer: passing over a card shouldn't start a video. */
const TRAILER_DELAY_MS = 500;
/** 16:9 over the poster's 2:3 at the same height. */
const WIDE = (16 / 9) * (3 / 2);

/**
 * Poster that, when pointed at or selected, expands IN PLACE to a 16:9 banner (with a muted trailer on capable
 * devices). Clicking it opens the title's page. Touch devices open a bottom sheet instead (see hover-preview.tsx).
 *
 * `inline` (carousels): the card itself widens and pushes its neighbours aside; its details show underneath.
 * default (grids): the card grows over its neighbours from its own spot, towards the side with more room.
 */
export const PosterCard = memo(function PosterCard({ item, className, inline = false }: { item: CardItem; className?: string; inline?: boolean }) {
  const { openSheet, inList, toggleList, onDemand, playOnDemand, dismiss } = useApp();
  const root = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [side, setSide] = useState<"left" | "right">("left");
  const [broken, setBroken] = useState(false);
  const d = useDetails(item, expanded);

  const clear = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  useEffect(() => clear, []);

  const schedule = (delay: number) => {
    clear();
    timer.current = setTimeout(() => {
      const r = root.current?.getBoundingClientRect();
      if (r) setSide(r.left + r.width / 2 > window.innerWidth * 0.55 ? "right" : "left");
      setExpanded(true);
    }, delay);
  };
  const collapse = () => { clear(); setExpanded(false); };

  // Keep the grown card fully on screen once the width transition is done.
  useEffect(() => {
    if (!expanded || !inline) return;
    const t = setTimeout(() => root.current?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" }), 330);
    return () => clearTimeout(t);
  }, [expanded, inline]);

  // Esc collapses; scrolling the page away does too.
  useEffect(() => {
    if (!expanded) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && collapse();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [expanded]);

  const remove = () => {
    // Hand the selection to a neighbour first, so a remote doesn't lose its place when this card disappears.
    const near = (root.current?.nextElementSibling ?? root.current?.previousElementSibling)?.querySelector<HTMLElement>("[data-card]");
    if (root.current?.querySelector(":focus-visible")) near?.focus({ preventScroll: true });
    void dismiss(item);
  };

  const poster = broken ? null : tmdbImg(item.posterPath, "w342");
  const backdrop = tmdbImg(item.backdropPath ?? d?.backdropPath, "w780") ?? tmdbImg(item.posterPath, "w500");
  const play = playHref({ ...item, playFileId: item.playFileId ?? d?.playFileId ?? null, available: item.available || !!d?.available });
  const saved = inList(item);
  const year = d?.year ?? item.year;
  const overview = item.overview || d?.overview;
  const facts = [
    d?.genres?.[0] ?? (item.type === "tv" ? "Series" : "Film"),
    year,
    d?.seasons ? `${d.seasons} season${d.seasons > 1 ? "s" : ""}` : d?.runtime ? fmtDuration(d.runtime * 60) : null,
  ].filter(Boolean);

  const cardBox: React.CSSProperties = inline
    ? { width: expanded ? `calc(var(--cw) * ${WIDE})` : "var(--cw)", height: "calc(var(--cw) * 1.5)" }
    : { aspectRatio: "2 / 3" };
  const round = "liquid flex size-9 items-center justify-center rounded-full transition hover:!bg-white hover:text-black";
  const body = (
    <div
      className={clsx(
        "absolute top-0 h-full",
        inline ? "inset-0" : "transition-[width] duration-300 ease-out",
        !inline && (side === "right" ? "right-0" : "left-0"),
        !inline && expanded && "z-30",
      )}
      style={inline ? undefined : { width: expanded ? `${WIDE * 100}%` : "100%" }}
    >
      <div className={clsx("relative size-full rounded-md bg-surface transition-shadow duration-300", expanded && "shadow-[0_24px_60px_-12px_rgba(0,0,0,0.95)] ring-[3px] ring-white")}>
        <Link
          href={cardHref(item)}
          data-card
          aria-label={item.title}
          className="absolute inset-0 block overflow-hidden rounded-md outline-none"
          onClick={(e) => {
            // Touch devices: first tap opens the bottom sheet instead of navigating.
            if (window.matchMedia("(hover: none)").matches && item.tmdbId) { e.preventDefault(); openSheet(item); }
          }}
        >
          {poster ? (
            <img src={poster} alt={item.title} loading="lazy" draggable={false} onError={() => setBroken(true)} className={clsx("absolute inset-0 size-full object-cover transition-opacity duration-300", expanded && backdrop && "opacity-0")} />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-surface-2 p-3 text-center text-sm text-muted">{item.title}</div>
          )}
          {backdrop && <img src={backdrop} alt="" draggable={false} className={clsx("absolute inset-0 size-full object-cover transition-opacity duration-300", expanded ? "opacity-100" : "opacity-0")} />}
          {expanded && d?.trailerKey && <CardTrailer trailerKey={d.trailerKey} title={item.title} card={root} />}
          {!expanded && (item.progress || item.subtitle) && (
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-2 pt-8">
              {item.subtitle && <p className="mb-1 truncate text-[11px] text-white/80">{item.subtitle}</p>}
              {item.progress && item.progress.duration > 0 && <ProgressBar value={item.progress.position / item.progress.duration} />}
            </div>
          )}
          {expanded && (
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent p-3 pt-14">
              <p className="line-clamp-2 text-lg font-extrabold leading-tight drop-shadow">{item.title}</p>
              {item.subtitle && <p className="truncate text-xs text-white/80">{item.subtitle}</p>}
              {!inline && <p className="mt-0.5 truncate text-[11px] text-white/75">{facts.join(" · ")}</p>}
              {item.progress && item.progress.duration > 0 && <div className="mt-2"><ProgressBar value={item.progress.position / item.progress.duration} /></div>}
            </div>
          )}
        </Link>

        {item.available && (
          <div className="pointer-events-none absolute left-1.5 top-1.5">
            <span className="flex items-center gap-1 rounded bg-accent/90 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide shadow"><Library className="size-3" /> In library</span>
          </div>
        )}

        {/* Quick actions. On a TV only "remove from Continue Watching" stays (OK opens the title, Down goes on). */}
        {expanded && (
          <div data-card-actions className="pointer-events-none absolute right-2 top-2 flex gap-1.5 [&>*]:pointer-events-auto">
            {play ? (
              <Link data-optional href={play} aria-label="Play" className={round}><Play className="size-4 fill-current" /></Link>
            ) : onDemand && item.tmdbId ? (
              <button data-optional type="button" onClick={() => playOnDemand(item, item.episode?.season, item.episode?.number)} aria-label="Play (streams on demand)" title="Play: streams on demand" className={round}><Zap className="size-4 fill-current" /></button>
            ) : null}
            <button data-optional type="button" onClick={() => toggleList(item)} aria-label={saved ? "Remove from My List" : "Add to My List"} className={round}>
              {saved ? <Check className="size-4" /> : <Plus className="size-4" />}
            </button>
            {item.resumable && (
              <button type="button" onClick={remove} aria-label="Remove from Continue Watching" title="Remove from Continue Watching" className={round}><X className="size-4" /></button>
            )}
          </div>
        )}
      </div>

      {expanded && inline && (
        <div className="pointer-events-none absolute inset-x-0 top-full pt-2.5">
          <div className="flex items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-xs font-semibold text-white/85">
            {facts.map((f, n) => <span key={n}>{n > 0 && <span className="mr-1.5 text-white/40">•</span>}{f}</span>)}
            {d?.certification && <Badge>{d.certification}</Badge>}
            {d?.rating ? <span className="ml-1 text-emerald-400">{Math.round(d.rating * 10)}% match</span> : null}
          </div>
          {overview && <p className="mt-1 line-clamp-2 text-xs leading-4 text-white/60">{overview}</p>}
        </div>
      )}
    </div>
  );

  return (
    <div
      ref={root}
      data-card-root
      data-expanded={expanded ? "" : undefined}
      onPointerEnter={(e) => { if (e.pointerType === "mouse") schedule(HOVER_DELAY_MS); }}
      onPointerLeave={(e) => { if (e.pointerType === "mouse") collapse(); }}
      // Keyboard / remote: resting on a card opens it like a mouse hover would.
      onFocus={(e) => { if ((e.target as HTMLElement).matches(":focus-visible") && !expanded) schedule(FOCUS_DELAY_MS); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) collapse(); }}
      style={cardBox}
      className={clsx(
        "relative shrink-0 transition-[width] duration-300 ease-out",
        inline ? "[--cw:118px] sm:[--cw:160px] lg:[--cw:clamp(170px,13.5vw,260px)]" : "w-full",
        !expanded && "has-[[data-card]:focus-visible]:z-20",
        expanded && "z-30",
        className,
      )}
    >
      {body}
    </div>
  );
});

/** Muted trailer of the expanded card. Its device/visibility watchers exist only here, not once per poster on the page. */
function CardTrailer({ trailerKey, title, card }: { trailerKey: string; title: string; card: React.RefObject<HTMLDivElement | null> }) {
  const env = useTrailerEnv();
  const visible = usePageVisible();
  const inView = useInView(card, true);
  const [due, setDue] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDue(true), TRAILER_DELAY_MS);
    return () => clearTimeout(t);
  }, []);
  if (!due || !shouldMountTrailer(env, { visible, inView })) return null;
  return (
    <iframe
      title={`${title} trailer`}
      tabIndex={-1}
      className="pointer-events-none absolute inset-0 size-full scale-[1.02]"
      allow="autoplay; encrypted-media"
      referrerPolicy="strict-origin-when-cross-origin"
      src={trailerEmbedUrl(trailerKey, { ambient: true })}
    />
  );
}

export function PosterSkeleton() {
  return <div className="skeleton aspect-[2/3] w-full" />;
}
