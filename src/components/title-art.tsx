"use client";
import { useState } from "react";
import clsx from "clsx";
import { tmdbImg } from "@/lib/types";

/** A title's own logo, or its name as text when there's no logo (or it won't load). `className` sizes the logo. */
export function TitleArt({ title, logoPath, className, children }: { title: string; logoPath?: string | null; className: string; children: React.ReactNode }) {
  const [broken, setBroken] = useState<string | null>(null);
  const src = tmdbImg(logoPath, "w500");
  if (!src || broken === src) return <>{children}</>;
  return <img src={src} alt={title} draggable={false} onError={() => setBroken(src)} className={clsx("object-contain object-left-bottom drop-shadow-lg", className)} />;
}
