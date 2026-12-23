"use client";
import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { MobileTabs, Navbar } from "./navbar";
import { MusicShell } from "./music/shell";
import { MusicSpacer, PlayerBar } from "./music/player-bar";
import { useMusic } from "./music/player-provider";

/** Watch (movies and TV) and Music are two apps with their own interface; the URL decides which one is showing. */
export function AppChrome({ profile, isAdmin, children }: { profile: { name: string; avatar: string }; isAdmin: boolean; children: React.ReactNode }) {
  const path = usePathname();
  const music = path.startsWith("/music");
  if (path.startsWith("/music/welcome")) return <main>{children}</main>; // onboarding: full screen, no chrome
  if (music) {
    return (
      <div key="music" className="app-enter">
        <MusicShell profile={profile} isAdmin={isAdmin}>{children}</MusicShell>
        <PlayerBar />
      </div>
    );
  }
  // Discord presence belongs to both apps (it shows what's playing), so the music carries on there.
  const shared = path === "/discord";
  return (
    <div key="watch" data-app="watch" className="app-enter">
      {!shared && <PauseMusic />}
      <Navbar profile={profile} isAdmin={isAdmin} />
      <main className="pb-24 md:pb-16">{children}{shared && <MusicSpacer />}</main>
      {shared && <PlayerBar />}
      <MobileTabs />
    </div>
  );
}

/** Watch has no music bar, so music doesn't keep playing out of sight. The queue is still there on the way back. */
function PauseMusic() {
  const { pause } = useMusic();
  useEffect(() => pause(), [pause]);
  return null;
}
