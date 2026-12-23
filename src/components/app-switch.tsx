"use client";
import Link from "next/link";
import clsx from "clsx";
import { Clapperboard, Music2 } from "lucide-react";
import { APP_HOME, rememberApp, type AppId } from "@/lib/app-switch";

const APPS = [
  { id: "stream", label: "Watch", icon: Clapperboard },
  { id: "music", label: "Music", icon: Music2 },
] as const;

/** The Watch | Music switch in the middle of both top bars. Picking the other one swaps the whole interface. */
export function AppSwitch({ active, className }: { active: AppId; className?: string }) {
  return (
    <div role="group" aria-label="Switch between Watch and Music" className={clsx("flex shrink-0 rounded-full border border-white/10 bg-black/40 p-0.5 text-sm font-semibold backdrop-blur", className)}>
      {APPS.map((a) => (
        <Link
          key={a.id} href={APP_HOME[a.id]} aria-current={a.id === active ? "true" : undefined} onClick={() => rememberApp(a.id)}
          className={clsx("flex items-center gap-1.5 rounded-full px-3.5 py-2 transition pointer-fine:py-1.5", a.id === active ? "bg-white text-black" : "text-white/70 hover:text-white")}
        >
          <a.icon className="hidden size-4 min-[420px]:block" /> {a.label}
        </Link>
      ))}
    </div>
  );
}
