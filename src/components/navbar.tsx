"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import clsx from "clsx";
import { Bookmark, ChevronDown, Clapperboard, Gamepad2, Home, LayoutGrid, LogOut, Search, Settings2, Tv, Users, X } from "lucide-react";
import { AppSwitch } from "./app-switch";
import { Avatar, Logo } from "./brand";
import { api } from "./ui";
import { isTvMode, setTvMode } from "./spatial-nav";

const LINKS = [
  { href: "/", label: "Home", icon: Home },
  { href: "/browse/tv", label: "TV Shows", icon: Tv },
  { href: "/browse/movies", label: "Movies", icon: Clapperboard },
  { href: "/my-list", label: "My List", icon: Bookmark },
];
const isOn = (path: string, href: string) => (href === "/" ? path === "/" : path.startsWith(href));

/**
 * Watch's top bar, laid out for a TV: who's watching on the left, the sections as pills in the middle (with the
 * Watch | Music switch), the logo on the right. Phones get logo, switch, search and avatar; their sections are the
 * floating tab bar at the bottom.
 */
export function Navbar({ profile, isAdmin }: { profile: { name: string; avatar: string }; isAdmin: boolean }) {
  const path = usePathname();
  const router = useRouter();
  const [solid, setSolid] = useState(false);
  const [searching, setSearching] = useState(false);
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const on = () => setSolid(window.scrollY > 24);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  useEffect(() => { if (searching) input.current?.focus(); }, [searching]);
  useEffect(() => { if (!path.startsWith("/search")) { setQ(""); setSearching(false); } }, [path]);

  const onSearch = (v: string) => {
    setQ(v);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => (v.trim().length >= 2 ? router.replace(`/search?q=${encodeURIComponent(v.trim())}`) : v === "" && path.startsWith("/search") && router.replace("/")), 300);
  };
  const account = <AccountMenu profile={profile} isAdmin={isAdmin} />;

  return (
    <nav className={clsx(
      "fixed inset-x-0 top-0 z-40 flex h-16 items-center gap-2 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] transition-colors duration-300 md:grid md:grid-cols-[1fr_auto_1fr] md:gap-4 lg:px-12",
      solid ? "bg-gradient-to-b from-bg from-25% via-bg/80 to-transparent" : "bg-gradient-to-b from-black/80 to-transparent",
    )}>
      <div className="hidden justify-self-start md:block">{account}</div>
      <Link href="/" aria-label="Rift home" className={clsx("shrink-0 md:order-3 md:justify-self-end", searching && "hidden md:block")}><Logo /></Link>

      <div className={clsx("flex min-w-0 items-center justify-center gap-3 md:order-2", searching ? "flex-1" : "ml-auto md:ml-0")}>
        <AppSwitch active="stream" className={clsx(searching && "hidden lg:flex")} />
        <div className={clsx("liquid flex min-w-0 items-center gap-1 rounded-full p-0.5", searching && "flex-1 md:flex-none")}>
          <div className={clsx("flex items-center overflow-hidden rounded-full border transition-all", searching ? "min-w-0 flex-1 border-white/30 bg-black/40 md:w-80 md:flex-none" : "w-9 border-transparent")}>
            <button data-search aria-label="Search" onClick={() => { setSearching(true); input.current?.focus(); }} className="flex size-9 shrink-0 items-center justify-center rounded-full hover:bg-white/15"><Search className="size-5" /></button>
            {searching && (
              <>
                <input ref={input} value={q} onChange={(e) => onSearch(e.target.value)} onBlur={() => !q && setSearching(false)} placeholder="Titles, people, genres" className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-white/40" />
                {q && <button aria-label="Clear" onClick={() => { setQ(""); input.current?.focus(); }} className="px-2.5 py-2"><X className="size-4" /></button>}
              </>
            )}
          </div>
          <ul className={clsx("hidden items-center gap-1 text-sm font-semibold md:flex", searching && "md:hidden xl:flex")}>
            {LINKS.map((l) => (
              <li key={l.href}>
                <Link href={l.href} aria-current={isOn(path, l.href) ? "page" : undefined} className={clsx("block whitespace-nowrap rounded-full px-3 py-1.5 transition lg:px-4", isOn(path, l.href) ? "bg-white/20 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]" : "text-white/75 hover:text-white")}>{l.label}</Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className={clsx("md:hidden", searching && "hidden")}>{account}</div>
    </nav>
  );
}

function AccountMenu({ profile, isAdmin }: { profile: { name: string; avatar: string }; isAdmin: boolean }) {
  const path = usePathname();
  const router = useRouter();
  const [menu, setMenu] = useState(false);
  const [tv, setTv] = useState(false);
  useEffect(() => setMenu(false), [path]);

  async function signOut() {
    await api("/api/auth/logout", { method: "POST" });
    router.replace("/login");
    router.refresh();
  }

  return (
    <div className="relative">
      <button onClick={() => { setTv(isTvMode()); setMenu((m) => !m); }} aria-label="Account menu" aria-expanded={menu} className="flex items-center gap-1 rounded-md outline-none ring-accent focus-visible:ring-2">
        <Avatar avatar={profile.avatar} size={34} className="m-[3px]" />
        <ChevronDown className={clsx("hidden size-4 text-white/70 transition md:block", menu && "rotate-180")} />
      </button>
      {menu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMenu(false)} />
          <div className="liquid liquid-menu absolute right-0 z-50 mt-3 w-56 overflow-hidden rounded-2xl py-1.5 text-sm md:left-0 md:right-auto">
            <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3"><Avatar avatar={profile.avatar} size={32} /><span className="truncate font-semibold">{profile.name}</span></div>
            <Link href="/apps" className="flex items-center gap-3 px-4 py-2.5 hover:bg-white/10"><LayoutGrid className="size-4" /> Switch app</Link>
            <Link href="/profiles" className="flex items-center gap-3 px-4 py-2.5 hover:bg-white/10"><Users className="size-4" /> Switch profile</Link>
            <Link href="/profiles?manage=1" className="flex items-center gap-3 px-4 py-2.5 hover:bg-white/10"><Settings2 className="size-4" /> Manage profiles</Link>
            <Link href="/discord" className="flex items-center gap-3 px-4 py-2.5 hover:bg-white/10"><Gamepad2 className="size-4" /> Discord presence</Link>
            {isAdmin && <Link href="/admin" className="flex items-center gap-3 px-4 py-2.5 text-violet-300 hover:bg-white/10"><Settings2 className="size-4" /> Admin dashboard</Link>}
            <button onClick={() => { setTvMode(!tv); setTv(!tv); }} role="switch" aria-checked={tv} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-white/10">
              <Tv className="size-4" /> TV mode <span className={clsx("ml-auto rounded-full px-2 py-0.5 text-[10px] font-bold uppercase", tv ? "bg-accent text-white" : "bg-white/10 text-white/50")}>{tv ? "On" : "Off"}</span>
            </button>
            <button onClick={signOut} className="flex w-full items-center gap-3 border-t border-white/10 px-4 py-2.5 text-left hover:bg-white/10"><LogOut className="size-4" /> Sign out</button>
          </div>
        </>
      )}
    </div>
  );
}

/** Floating tab bar for phones (the top bar's pills are hidden below md). Title pages show their own section tabs. */
export function MobileTabs() {
  const path = usePathname();
  if (path.startsWith("/title/")) return null;
  return (
    <nav aria-label="Main" className="liquid fixed inset-x-3 bottom-[max(0.6rem,env(safe-area-inset-bottom))] z-40 mx-auto grid max-w-md grid-cols-4 rounded-full p-1 md:hidden">
      {LINKS.map((l) => {
        const on = isOn(path, l.href);
        return (
          <Link key={l.href} href={l.href} aria-current={on ? "page" : undefined} className={clsx("flex flex-col items-center gap-1 rounded-full px-2 py-1.5 text-[11px] leading-none transition", on ? "bg-white/20 font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]" : "text-white/70")}>
            <l.icon className="size-5" strokeWidth={on ? 2.4 : 2} />
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}
