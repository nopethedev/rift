"use client";
import { useEffect, useState } from "react";
import { readTrailerEnv, type TrailerEnv } from "@/lib/trailer-policy";

/** Current browser/device hints; updates when TV mode, reduced motion or the connection hint changes. */
export function useTrailerEnv(): TrailerEnv {
  const [env, setEnv] = useState<TrailerEnv>(() => readTrailerEnv());
  useEffect(() => {
    const update = () => setEnv(readTrailerEnv());
    update();
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    mq?.addEventListener?.("change", update);
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
    connection?.addEventListener?.("change", update);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      mq?.removeEventListener?.("change", update);
      connection?.removeEventListener?.("change", update);
      mo?.disconnect();
    };
  }, []);
  return env;
}

/** True while the tab/app is in the foreground. */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** True while `ref.current` intersects the viewport (only observed while `active`). */
export function useInView(ref: { current: Element | null }, active: boolean): boolean {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    if (!active) {
      setInView(false);
      return;
    }
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1];
        if (e) setInView(e.isIntersecting);
      },
      { threshold: 0.1 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, active]);
  return inView;
}
