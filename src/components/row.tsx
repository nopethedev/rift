"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { CardItem } from "@/lib/types";
import { PosterCard } from "./poster-card";
import { useApp } from "./providers";

// Where each row was scrolled to, so that going back finds the page the way you left it.
const offsets = new Map<string, number>();
let wentBackAt = -Infinity;
if (typeof window !== "undefined") window.addEventListener("popstate", () => { wentBackAt = performance.now(); }, true);
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** Horizontal carousel with scroll-snap and edge-aware arrows. */
export function Row({ title, items: all, href }: { title: string; items: CardItem[]; href?: string }) {
  const { dismissed } = useApp();
  const items = all.some(dismissed) ? all.filter((i) => !dismissed(i)) : all;
  const scroller = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ left: false, right: true });
  const key = `${usePathname()}|${title}`;
  const update = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollLeft > 8, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 8;
    // Runs on every scroll frame: keep the old object unless an arrow really has to appear or go, or every card re-renders.
    setEdge((s) => (s.left === left && s.right === right ? s : { left, right }));
    offsets.set(key, el.scrollLeft);
  }, [key]);
  useIsoLayoutEffect(() => {
    const at = offsets.get(key);
    if (at && performance.now() - wentBackAt < 5000) scroller.current?.scrollTo({ left: at, behavior: "instant" });
  }, [key]);
  useEffect(() => {
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [update, items]);

  if (!items.length) return null;
  const page = (dir: 1 | -1) => scroller.current?.scrollBy({ left: dir * scroller.current.clientWidth * 0.9, behavior: "smooth" });

  return (
    <section className="group/row relative">
      <h2 className="px-4 text-base font-bold tracking-tight sm:px-12 sm:text-xl">{title}</h2>
      <div className="relative">
        {edge.left && (
          <button tabIndex={-1} aria-label="Scroll left" onClick={() => page(-1)} className="absolute bottom-[4.75rem] left-0 top-0 z-10 hidden w-12 items-center justify-center bg-gradient-to-r from-bg to-transparent opacity-0 transition group-hover/row:opacity-100 sm:flex">
            <ChevronLeft className="size-8" />
          </button>
        )}
        {/* The room under the posters holds the details of the selected one (mouse and remote), so nothing jumps. */}
        <div ref={scroller} data-row={title} data-anchor="start" onScroll={update} className="no-scrollbar flex gap-2.5 overflow-x-auto overscroll-x-contain scroll-smooth px-4 py-3 sm:px-12 [@media(hover:hover)]:pb-[4.75rem]">
          {items.map((it) => (
            <PosterCard key={it.key} item={it} inline />
          ))}
        </div>
        {edge.right && (
          <button tabIndex={-1} aria-label="Scroll right" onClick={() => page(1)} className="absolute bottom-[4.75rem] right-0 top-0 z-10 hidden w-12 items-center justify-center bg-gradient-to-l from-bg to-transparent opacity-0 transition group-hover/row:opacity-100 sm:flex">
            <ChevronRight className="size-8" />
          </button>
        )}
      </div>
    </section>
  );
}

export function RowSkeleton() {
  return (
    <div>
      <div className="skeleton mx-4 h-6 w-48 sm:mx-12" />
      <div className="flex gap-2.5 overflow-hidden px-4 py-3 sm:px-12 [@media(hover:hover)]:pb-[4.75rem]">
        {Array.from({ length: 9 }).map((_, i) => (
          <div key={i} className="skeleton aspect-[2/3] w-[118px] shrink-0 sm:w-[160px] lg:w-[clamp(170px,13.5vw,260px)]" />
        ))}
      </div>
    </div>
  );
}
