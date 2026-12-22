"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertTriangle, ArrowLeft, AudioLines, Check, Gauge, Languages, Loader2, Maximize, Minimize, Pause, Play, RotateCcw, RotateCw, Search, SkipForward, SlidersHorizontal, Sparkles, Subtitles, Settings, Volume1, Volume2, VolumeX,
} from "lucide-react";
import type { PlayerInfo } from "@/lib/types";
import { decide, pickAudioEncoder, type PlayMode } from "@/lib/compat";
import { pickAudio, pickSubtitle, readPrefs, readSpeed, savePrefs, saveSpeed } from "@/lib/player-prefs";
import { type SubtitleStyle, DEFAULT_STYLE, readDelay, readStyle, saveDelay, saveStyle } from "@/lib/subtitle-style";
import { SubtitleFinder } from "../subtitle-finder";
import { SeekBar, fmt } from "./seek-bar";
import { SubtitleLayer, SubtitleSettings } from "./subtitles";
import { type Engine, MediabunnyEngine, startDirect, startHls } from "./engines";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const langName = (l?: string) => { try { return l ? new Intl.DisplayNames(["en"], { type: "language" }).of(l) ?? l : undefined; } catch { return l; } };
const codecLabel = (c: string) => ({ eac3: "Dolby Digital+", ac3: "Dolby Digital", aac: "AAC", opus: "Opus", dts: "DTS", truehd: "TrueHD", flac: "FLAC", mp3: "MP3" }[c] ?? c.toUpperCase());

/** Transcodes this tab just left. The next one waits for them, because the worker only runs a few at a time. */
const leaving = new Set<Promise<unknown>>();
function leaveHls(fileId: string, session: string, viewer: string) {
  const p = fetch(`/api/media/${fileId}/hls?${new URLSearchParams({ session, viewer })}`, { method: "DELETE", keepalive: true }).catch(() => {});
  leaving.add(p);
  void p.finally(() => leaving.delete(p));
}

type Menu = null | "subs" | "audio" | "quality" | "speed";

export function Player({ fileId, torrent = false, web = false }: { fileId: string; torrent?: boolean; web?: boolean }) {
  // Torrent streams: served by /api/ondemand/:id. Web host streams: proxied by /api/ondemand/web/:id. Both keep the
  // session alive with a heartbeat and cannot be transcoded on the server.
  const urls = web
    ? { info: `/api/ondemand/web/${fileId}/info`, file: `/api/ondemand/web/${fileId}/file`, beat: `/api/ondemand/web/${fileId}/beat` }
    : torrent
      ? { info: `/api/ondemand/${fileId}/info`, file: `/api/ondemand/${fileId}/file`, beat: `/api/ondemand/${fileId}` }
      : { info: `/api/media/${fileId}/info`, file: `/api/stream/${fileId}`, beat: "" };
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const streamId = useRef(crypto.randomUUID().replace(/-/g, "").slice(0, 24));
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSave = useRef(0);
  const transcode = useRef<string | null>(null); // worker session in use

  const [info, setInfo] = useState<PlayerInfo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [mode, setMode] = useState<PlayMode>("direct");
  const [detail, setDetail] = useState("");
  const [audioOrdinal, setAudioOrdinal] = useState(0);
  const [forceHls, setForceHls] = useState(false);
  const [heights, setHeights] = useState<number[]>([]);
  const [quality, setQuality] = useState<number | "auto">("auto");
  const [subIndex, setSubIndex] = useState(-1);
  const [subStyle, setSubStyle] = useState<SubtitleStyle>(DEFAULT_STYLE);
  const [subDelay, setSubDelay] = useState<Record<string, number>>({});
  const [subPanel, setSubPanel] = useState(false);
  const [speed, setSpeedState] = useState(() => (typeof window === "undefined" ? 1 : readSpeed(SPEEDS)));

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [full, setFull] = useState(false);
  const [controls, setControls] = useState(true);
  const controlsRef = useRef(true);
  useEffect(() => { controlsRef.current = controls; }, [controls]);
  const [menu, setMenu] = useState<Menu>(null);
  const [nextIn, setNextIn] = useState<number | null>(null);
  const [finder, setFinder] = useState(false);
  const [touch, setTouch] = useState(false);
  const [flash, setFlash] = useState<{ side: "left" | "right"; n: number; secs: number } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Seeking in progress: `to` is set while several presses are being added up. */
  const seek = useRef<{ to: number | null; at: number; timer: ReturnType<typeof setTimeout> | null }>({ to: null, at: 0, timer: null });
  /** Where the video was told to go. The bar and the clock stay there until it arrives, however long the loading takes. */
  const goal = useRef<{ t: number; tries: number } | null>(null);
  const scrubbing = useRef(false);
  const barRef = useRef<HTMLDivElement>(null);
  const [barH, setBarH] = useState(0);
  const tapRef = useRef<{ at: number; x: number; timer: ReturnType<typeof setTimeout> | null }>({ at: 0, x: 0, timer: null });
  const [subRev, setSubRev] = useState<Record<string, number>>({});
  const aiSeen = useRef<Record<string, string>>({});
  const aiRevSeen = useRef<Record<string, string>>({});
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMsg, setAiMsg] = useState("");

  // A web host stream carries no duration table: the <video> element reports it once the metadata is in.
  const [elDuration, setElDuration] = useState(0);
  const duration = info?.durationSec || elDuration || 0;

  /* ---- load info ---- */
  useEffect(() => {
    let live = true;
    fetch(urls.info)
      .then(async (r) => { if (!r.ok) throw new Error((await r.json()).error ?? "Failed to load media"); return r.json() as Promise<PlayerInfo>; })
      .then((i) => {
        if (!live) return;
        setInfo(i);
        // Start with the languages picked last time (on this device), else the file's defaults.
        const prefs = readPrefs();
        setAudioOrdinal(pickAudio(i.audio, prefs.audio));
        setSubIndex(pickSubtitle(i.subtitles, prefs.subtitle));
      })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [fileId]);

  /* ---- touch devices: tap shows/hides the controls, double-tap the sides seeks, the screen stays awake while playing ---- */
  useEffect(() => {
    const mq = window.matchMedia("(pointer: coarse)");
    const f = () => setTouch(mq.matches);
    f();
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, []);
  useEffect(() => {
    if (!playing || !("wakeLock" in navigator)) return;
    let lock: { release(): Promise<void> } | null = null;
    let live = true;
    const grab = () => (navigator as unknown as { wakeLock: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock.request("screen").then((l) => { if (live) lock = l; else void l.release(); }).catch(() => {});
    void grab();
    const vis = () => { if (document.visibilityState === "visible" && live) void grab(); }; // the lock is dropped when the tab is hidden
    document.addEventListener("visibilitychange", vis);
    return () => { live = false; document.removeEventListener("visibilitychange", vis); void lock?.release().catch(() => {}); };
  }, [playing]);

  /* ---- automatic (AI) subtitles: poll while they are generated and reload the track so new cues appear ---- */
  const generating = info?.subtitles.some((s) => s.auto && s.status === "generating") ?? false;
  useEffect(() => {
    if (!generating || torrent) return;
    let live = true;
    const poll = async () => {
      try {
        const r = await fetch(`/api/subtitles/ai/${fileId}`);
        if (!r.ok || !live) return;
        const st = (await r.json()) as { subtitle?: { id: string; status: "generating" | "ready" | "failed"; progress: number; label: string; note?: string; vttVersion?: number } };
        const u = st.subtitle;
        if (!u || !live) return;
        // Update only when something changed: a new info object restarts nothing, but avoids needless renders.
        const seen = `${u.status}|${u.progress}|${u.label}|${u.note ?? ""}|${u.vttVersion ?? 0}`;
        if (aiSeen.current[u.id] !== seen) {
          aiSeen.current[u.id] = seen;
          setInfo((i) => {
            if (!i) return i;
            const cur = i.subtitles.find((s) => s.id === u.id);
            if (!cur || (cur.status === u.status && cur.progress === u.progress && cur.label === u.label && (cur.note ?? "") === (u.note ?? ""))) return i;
            return { ...i, subtitles: i.subtitles.map((s) => (s.id === u.id ? { ...s, status: u.status, progress: u.progress, label: u.label, note: u.note } : s)) };
          });
        }
        // Reload the <track> only when the VTT file really changed (new cues) or the job ended, not on every poll.
        const rev = `${u.status}|${u.vttVersion ?? 0}`;
        if (aiRevSeen.current[u.id] !== rev) {
          aiRevSeen.current[u.id] = rev;
          setSubRev((m) => ({ ...m, [u.id]: (m[u.id] ?? 0) + 1 }));
        }
      } catch { /* try again */ }
    };
    const t = setInterval(poll, 4000);
    return () => { live = false; clearInterval(t); };
  }, [generating, fileId, torrent]);

  async function startAi(translate: boolean) {
    if (!info) return;
    setAiBusy(true); setAiMsg("");
    try {
      const r = await fetch(`/api/subtitles/ai/${fileId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ translate, startSec: Math.floor(position()) }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Could not start");
      const s = j.subtitle as { id: string; status: "generating" | "ready" | "failed"; progress: number; label: string; language?: string; note?: string };
      setInfo((i) => {
        if (!i) return i;
        const entry = { id: s.id, label: s.label, language: s.language, isDefault: false, auto: true, status: s.status, progress: s.progress, note: s.note };
        const has = i.subtitles.some((x) => x.id === s.id);
        return { ...i, subtitles: has ? i.subtitles.map((x) => (x.id === s.id ? entry : x)) : [...i.subtitles, entry], ai: i.ai ? { ...i.ai, mayStart: false } : i.ai };
      });
      setSubIndex(info.subtitles.some((x) => x.id === s.id) ? info.subtitles.findIndex((x) => x.id === s.id) : info.subtitles.length);
      setMenu(null);
    } catch (e) { setAiMsg((e as Error).message); }
    setAiBusy(false);
  }

  /** The position that counts: where we are heading, else where the video is. */
  const position = () => goal.current?.t ?? videoRef.current?.currentTime ?? 0;
  const goTo = (t: number) => {
    goal.current = { t, tries: 0 };
    setTime(t);
    if (videoRef.current) videoRef.current.currentTime = t;
  };

  /* ---- (re)start engine whenever source options change ---- */
  const startAtRef = useRef<number | null>(null);
  // Only the fields that affect playback: subtitle progress updates must never restart the stream.
  const playKey = info ? JSON.stringify([info.fileId, info.durationSec, info.resumeSec, info.hls ?? null, info.video, info.audio, info.ladder, info.enforceMediabunnyAudio]) : "";
  useEffect(() => {
    const video = videoRef.current;
    if (!info || !video) return;
    let cancelled = false;
    const resumeAt = startAtRef.current ?? info.resumeSec;
    startAtRef.current = null;
    goal.current = { t: resumeAt, tries: 0 }; // the bar starts at the resume point, not at 0:00 until the video has loaded
    setTime(resumeAt);
    setBusy(true);
    setError("");

    (async () => {
      const d = web
        ? info.hls
          ? { mode: "hls" as const, reason: "Web host · HLS", audioTranscode: false }
          : { mode: "direct" as const, reason: "Web host · direct play", audioTranscode: false }
        : decide(info, audioOrdinal, forceHls && !torrent ? "hls" : undefined);
      setMode(d.mode);
      setDetail(d.reason);
      if (torrent && d.mode === "hls") {
        setError(`${d.reason}. On-demand streams can't be transcoded on the server — add this torrent to the library instead.`);
        setBusy(false);
        return;
      }
      let engine: Engine;
      try {
        if (d.mode === "direct") {
          engine = await startDirect(video, urls.file, resumeAt);
        } else if (d.mode === "mediabunny") {
          const track = info.audio[audioOrdinal] ?? info.audio[0];
          const audioCodec = await pickAudioEncoder(false); // AAC wherever the browser can encode it; Opus only as a fallback
          const e = new MediabunnyEngine(video, {
            url: urls.file, durationSec: info.durationSec, audioOrdinal, audioCodec, sourceAudioCodec: track?.codec,
            onBusy: (b) => !cancelled && setBusy(b), onError: (m) => !cancelled && setError(m),
          });
          engine = e;
          engineRef.current = e;
          await e.init(resumeAt);
        } else if (web) {
          engine = await startHls(video, urls.file, resumeAt, (m) => !cancelled && setError(m), "Web host");
        } else {
          await Promise.race([Promise.all(leaving), new Promise((r) => setTimeout(r, 3000))]);
          if (cancelled) return;
          const res = await fetch(`/api/media/${fileId}/hls`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ audioIndex: info.audio[audioOrdinal]?.index, startPosition: resumeAt || undefined, viewer: streamId.current }),
          });
          const body = await res.json();
          if (!res.ok) throw new Error(body.error ?? "Could not start transcoding");
          const hls = await startHls(video, body.masterUrl, resumeAt, (m) => !cancelled && setError(m));
          const stop = hls.destroy.bind(hls);
          hls.destroy = () => { transcode.current = null; void stop(); leaveHls(fileId, body.sessionId, streamId.current); };
          transcode.current = body.sessionId;
          engine = hls;
        }
      } catch (e) {
        if (!cancelled) {
          const msg = (e as Error).message;
          // Browser can't do the in-browser path: fall back to a server transcode once.
          if (!torrent && !forceHls && d.mode === "mediabunny") { setForceHls(true); startAtRef.current = resumeAt; return; }
          setError(msg);
          setBusy(false);
        }
        return;
      }
      if (cancelled) { engine.destroy(); return; }
      engineRef.current = engine;
      setDetail(engine.mode === "mediabunny" ? engine.detail : d.mode === "hls" ? (web ? engine.detail : `${engine.detail} — ${d.reason}`) : d.reason);
      if (engine.mode !== "mediabunny") setBusy(false);
      video.playbackRate = speed;
      video.play().catch(() => setPlaying(false));
      if (engine.mode === "hls") {
        const iv = setInterval(() => { if (engine.heights?.length) { setHeights(engine.heights); clearInterval(iv); } }, 500);
        setTimeout(() => clearInterval(iv), 15000);
      } else setHeights([]);
    })();

    return () => {
      cancelled = true;
      const e = engineRef.current;
      engineRef.current = null;
      if (e) {
        // keep position when the user switches audio/quality
        startAtRef.current = position() || null;
        void e.destroy();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playKey, audioOrdinal, forceHls, fileId]);

  /* ---- video element events ---- */
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const inRange = (t: number) => { const b = v.buffered; for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.1 && t <= b.end(i) + 0.1) return b.end(i); return 0; };
    // The bar shows the goal of a seek until the video is there.
    const settle = () => {
      const g = goal.current;
      if (g) {
        if (v.seeking || v.readyState < 2) return;
        if (Math.abs(v.currentTime - g.t) > 1.5 && g.tries++ < 1) { v.currentTime = g.t; return; } // skipped while the video was still opening
        goal.current = null;
      }
      if (seek.current.to === null && !scrubbing.current) setTime(v.currentTime);
    };
    let slow: ReturnType<typeof setTimeout> | undefined;
    const on = {
      play: () => setPlaying(true),
      pause: () => setPlaying(false),
      timeupdate: () => { settle(); setBuffered(inRange(v.currentTime)); },
      progress: () => setBuffered(inRange(v.currentTime)),
      seeking: () => { clearTimeout(slow); slow = setTimeout(() => { if (v.seeking) setBusy(true); }, 250); }, // a paused video never says "waiting"
      seeked: () => { clearTimeout(slow); setBusy(false); settle(); },
      waiting: () => setBusy(true),
      playing: () => { setBusy(false); settle(); },
      canplay: () => { setBusy(false); settle(); },
      loadedmetadata: () => setElDuration(Number.isFinite(v.duration) ? v.duration : 0),
      volumechange: () => { setVolume(v.volume); setMuted(v.muted); savePrefs({ volume: v.volume, muted: v.muted }); },
      ended: () => { if (info?.next) setNextIn(0); },
    };
    Object.entries(on).forEach(([k, f]) => v.addEventListener(k, f));
    return () => { clearTimeout(slow); Object.entries(on).forEach(([k, f]) => v.removeEventListener(k, f)); };
  }, [info]);

  /* ---- remembered volume ---- */
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const p = readPrefs();
    if (typeof p.volume === "number" && p.volume >= 0 && p.volume <= 1) v.volume = p.volume;
    if (p.muted) v.muted = true;
    setVolume(v.volume); setMuted(v.muted);
  }, []);
  useEffect(() => () => { if (seek.current.timer) clearTimeout(seek.current.timer); if (flashTimer.current) clearTimeout(flashTimer.current); }, []);

  /* ---- subtitles: drawn by <SubtitleLayer> ---- */
  const subId = info?.subtitles[subIndex]?.id;
  useEffect(() => setSubStyle(readStyle()), []);
  useEffect(() => { if (subId) setSubDelay((d) => (subId in d ? d : { ...d, [subId]: readDelay(subId) })); }, [subId]);

  /* ---- progress heartbeat + stream registration ---- */
  const save = useCallback((force = false) => {
    const v = videoRef.current;
    if (torrent || web || !v || !info || (!force && Date.now() - lastSave.current < 9000)) return;
    lastSave.current = Date.now();
    fetch("/api/progress", {
      method: "POST", keepalive: true, headers: { "content-type": "application/json" },
      body: JSON.stringify({ mediaFileId: fileId, position: position(), duration: info.durationSec || v.duration || 0, streamId: streamId.current, mode, detail }),
    }).catch(() => {});
  }, [fileId, info, mode, detail, torrent]);
  useEffect(() => { if (playing) save(); }, [time, playing, save]);
  // Torrent and web host streams: heartbeat every 15 s (even while paused) so the server keeps the session; ~1 min of
  // silence deletes it.
  useEffect(() => {
    if (!torrent && !web) return;
    const beat = () => fetch(urls.beat, { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "heartbeat" }) }).catch(() => {});
    beat();
    const t = setInterval(beat, 15000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [torrent, web, fileId]);
  useEffect(() => {
    if (torrent || web) return;
    const sid = streamId.current;
    const bye = () => { save(true); fetch(`/api/progress?streamId=${sid}`, { method: "DELETE", keepalive: true }).catch(() => {}); };
    // Closing the tab: also free the transcode. (Leaving inside the app does that when the engine is destroyed.)
    const hide = (e: PageTransitionEvent) => { bye(); if (!e.persisted && transcode.current) leaveHls(fileId, transcode.current, sid); };
    window.addEventListener("pagehide", hide);
    return () => { window.removeEventListener("pagehide", hide); bye(); };
  }, [save]);

  /* ---- next episode countdown ---- */
  const nearEnd = !!info?.next && duration > 0 && time > duration - 25;
  useEffect(() => {
    if (nextIn === null || !info?.next) return;
    if (nextIn <= 0) { save(true); router.replace(`/watch/${info.next.fileId}`); return; }
    const t = setTimeout(() => setNextIn(nextIn - 1), 1000);
    return () => clearTimeout(t);
  }, [nextIn, info, router, save]);
  useEffect(() => { if (nextIn === 0 && info?.next) router.replace(`/watch/${info.next.fileId}`); }, [nextIn, info, router]);

  /* ---- controls ---- */
  const poke = useCallback(() => {
    setControls(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (scrubbing.current) poke(); // the seek bar is being held
      else if (!videoRef.current?.paused) { setControls(false); setMenu(null); }
    }, document.documentElement.classList.contains("tv") ? 7000 : 3200);
  }, []);
  const closeSubPanel = useCallback(() => {
    setSubPanel(false);
    poke();
    setTimeout(() => wrapRef.current?.querySelector<HTMLElement>('button[aria-label="Subtitles"]')?.focus({ preventScroll: true }), 60); // a remote goes on where it was
  }, [poke]);
  const toggle = () => { const v = videoRef.current; if (!v) return; v.paused ? v.play().catch(() => {}) : v.pause(); };
  const setSpeed = (s: number) => { setSpeedState(s); saveSpeed(s); if (videoRef.current) videoRef.current.playbackRate = s; };
  /** Subtitle choice made by the user: also the choice for the next episode. */
  const chooseSub = (i: number) => {
    setSubIndex(i);
    const s = info?.subtitles[i];
    savePrefs({ subtitle: s ? { language: s.language ?? undefined, label: s.label } : { off: true } });
  };
  const showFlash = (side: "left" | "right", secs: number, add: boolean) => {
    setFlash((f) => ({ side, n: (f?.n ?? 0) + 1, secs: add && f?.side === side ? f.secs + secs : secs }));
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 700);
  };
  /**
   * Skip back / forward. The first press seeks at once. Holding the key or pressing again quickly adds the steps up and
   * seeks once at the end: every real seek refills the buffer (or restarts a transcode), so one per press would stall.
   */
  const seekBy = (d: number) => {
    const v = videoRef.current;
    poke();
    if (!v) return;
    const st = seek.current;
    const now = performance.now();
    const more = now - st.at < 450;
    st.at = now;
    const to = Math.min(Math.max(0, (st.to ?? position()) + d), duration || v.duration || 1e9);
    showFlash(d < 0 ? "left" : "right", Math.abs(d), more);
    if (!more) { goTo(to); return; }
    setTime(to);
    st.to = to;
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(() => { const t = st.to; st.to = null; st.timer = null; if (t !== null) goTo(t); }, 300);
  };
  /** Jump to an exact time (seek bar, number keys); drops a skip that is still adding up. */
  const seekTo = (t: number) => {
    scrubbing.current = false;
    if (seek.current.timer) clearTimeout(seek.current.timer);
    seek.current = { to: null, at: 0, timer: null };
    goTo(t);
  };
  /** The seek bar is being dragged: only the bar and the clock follow. */
  const scrubTo = (t: number) => { scrubbing.current = true; setTime(t); poke(); };
  /** Mouse: click = play/pause. Touch: one tap toggles the controls; a double tap on the left/right third seeks 10 s, in the middle it plays/pauses. */
  const onVideoTap = (e: React.MouseEvent) => {
    if (!touch) { toggle(); return; }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const t = tapRef.current;
    const now = Date.now();
    if (now - t.at < 300 && Math.abs(x - t.x) < 0.2) {
      if (t.timer) clearTimeout(t.timer);
      t.at = 0;
      if (x < 0.35) seekBy(-10);
      else if (x > 0.65) seekBy(10);
      else toggle();
      return;
    }
    t.at = now; t.x = x;
    if (t.timer) clearTimeout(t.timer);
    t.timer = setTimeout(() => { t.at = 0; if (controlsRef.current && !videoRef.current?.paused) { setControls(false); setMenu(null); } else poke(); }, 300);
  };
  const toggleFull = () => {
    const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    const wrap = wrapRef.current;
    if (wrap?.requestFullscreen) {
      // Phones: landscape while full screen (not supported everywhere; ignored when it fails)
      wrap.requestFullscreen().then(() => { if (touch) (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.("landscape").catch(() => {}); }).catch(() => {});
    } else v?.webkitEnterFullscreen?.(); // iPhone Safari only fullscreens the <video> itself
  };
  useEffect(() => {
    const f = () => { setFull(!!document.fullscreenElement); if (!document.fullscreenElement) { try { screen.orientation?.unlock?.(); } catch { /* not locked */ } } };
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);

  const [note, setNote] = useState("");
  useEffect(() => { if (!note) return; const t = setTimeout(() => setNote(""), 900); return () => clearTimeout(t); }, [note]);
  const subRef = useRef(-1);
  useEffect(() => { subRef.current = subIndex; }, [subIndex]);
  const lastSub = useRef(0);
  const toggleSubs = () => {
    if (!info?.subtitles.length) { setNote("No subtitles"); return; }
    if (subRef.current >= 0) { lastSub.current = subRef.current; chooseSub(-1); setNote("Subtitles off"); return; }
    const i = info.subtitles[lastSub.current] ? lastSub.current : 0; // back to the track that was on
    chooseSub(i); setNote(info.subtitles[i].label);
  };
  useEffect(() => {
    // Capture phase: runs before the global spatial navigation, which only gets the arrows we leave alone.
    const k = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.tagName === "INPUT" && (t as HTMLInputElement).type !== "range") return;
      if (document.querySelector('[aria-modal="true"]')) return; // a dialog (subtitle finder) owns the keyboard
      const v = videoRef.current;
      if (!v) return;
      const inUi = !!t?.closest("[data-player-ui]"); // a control (button / seek bar) has focus: remote / keyboard "menu mode"
      const onSeek = t?.getAttribute("aria-label") === "Seek";
      // Holding a skip key: ten steps a second are plenty.
      if (e.repeat && ["ArrowLeft", "ArrowRight", "j", "l"].includes(e.key) && (!inUi || onSeek) && performance.now() - seek.current.at < 100) { e.preventDefault(); return; }
      if (/^[0-9]$/.test(e.key) && duration) { seekTo((duration * Number(e.key)) / 10); poke(); return; }
      switch (e.key) {
        case "<": case ">": { const at = SPEEDS.indexOf(v.playbackRate); const s = SPEEDS[(at < 0 ? SPEEDS.indexOf(1) : at) + (e.key === ">" ? 1 : -1)]; if (s) { setSpeed(s); setNote(s === 1 ? "Normal speed" : `${s}×`); } break; }
        case "n": if (info?.next) setNextIn(0); break;
        case " ": case "k": if (inUi && t?.tagName === "BUTTON") return; e.preventDefault(); toggle(); break;
        case "Enter": if (inUi) { poke(); return; } e.preventDefault(); toggle(); break; // remote OK = play/pause
        case "j": seekBy(-10); break;
        case "l": seekBy(10); break;
        case "ArrowLeft": if (inUi && !onSeek) { poke(); return; } e.preventDefault(); seekBy(-10); break;
        case "ArrowRight": if (inUi && !onSeek) { poke(); return; } e.preventDefault(); seekBy(10); break;
        case "ArrowUp": case "ArrowDown":
          // Up/Down reveal the controls and move focus into them (TV remote); once inside, the spatial navigation takes over.
          // Volume: M, the volume slider, or the TV itself.
          poke();
          if (inUi && onSeek && e.key === "ArrowDown") {
            // The seek bar spans the full width, so geometry can't pick a button: go to Play/Pause first.
            e.preventDefault();
            wrapRef.current?.querySelector<HTMLElement>('[data-player-ui] button[aria-label="Play"], [data-player-ui] button[aria-label="Pause"]')?.focus();
            return;
          }
          if (inUi) return;
          e.preventDefault();
          setTimeout(() => wrapRef.current?.querySelector<HTMLElement>('[data-player-ui] input[aria-label="Seek"]')?.focus(), 60);
          return;
        case "m": v.muted = !v.muted; break;
        case "f": toggleFull(); break;
        case "c": toggleSubs(); break;
        case "BrowserBack": case "GoBack": case "XF86Back": e.preventDefault(); back(); return;
        default: if (e.keyCode === 10009 || e.keyCode === 461) { e.preventDefault(); back(); } return;
      }
      poke();
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, duration]);

  const pickQuality = (q: number | "auto") => {
    setQuality(q);
    setMenu(null);
    if (mode === "hls") engineRef.current?.setQuality?.(q);
    else if (q !== "auto") { startAtRef.current = position() || null; setForceHls(true); }
  };

  const back = () => { save(true); router.push(info?.backPath ?? "/"); };

  const showUi = (controls || !playing || !!menu) && !subPanel;
  // Subtitles move up while the controls are on screen (without the part of the bar that is only a shadow).
  useEffect(() => {
    const el = barRef.current;
    if (!showUi || !el) { setBarH(0); return; }
    const f = () => setBarH(Math.max(0, el.offsetHeight - 52));
    f();
    const ro = new ResizeObserver(f);
    ro.observe(el);
    return () => ro.disconnect();
  }, [showUi, !!info]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div ref={wrapRef} onPointerMove={(e) => { if (e.pointerType === "mouse") poke(); }} onClick={() => { setMenu(null); setSubPanel(false); }} className={clsx("fixed inset-0 select-none overflow-hidden bg-black", !showUi && !subPanel && "cursor-none")}>
      <video ref={videoRef} className={clsx("size-full bg-black object-contain", subPanel && "max-sm:object-top")} playsInline crossOrigin="use-credentials" onClick={(e) => { e.stopPropagation(); if (subPanel) { setSubPanel(false); return; } onVideoTap(e); }} onDoubleClick={() => { if (!touch) toggleFull(); }}>
        {info?.subtitles.map((s) => (
          <track key={`${s.id}:${subRev[s.id] ?? 0}`} kind="subtitles" label={s.label} srcLang={s.language?.slice(0, 2) ?? "und"} src={`/api/subtitles/${s.id}`} />
        ))}
      </video>

      <SubtitleLayer video={videoRef} index={subId ? subIndex : -1} trackKey={subId ? `${subId}:${subRev[subId] ?? 0}` : ""} delay={subId ? subDelay[subId] ?? 0 : 0} style={subStyle} covered={barH} preview={subPanel} />
      {subPanel && (
        <SubtitleSettings
          style={subStyle} onStyle={(x) => { setSubStyle(x); saveStyle(x); }}
          delay={subId ? subDelay[subId] ?? 0 : null} onDelay={(x) => { if (subId) { setSubDelay((d) => ({ ...d, [subId]: x })); saveDelay(subId, x); } }}
          onClose={closeSubPanel}
        />
      )}

      {(() => {
        const g = info?.subtitles.find((s) => s.auto && s.status === "generating");
        if (!g || !showUi) return null;
        const shown = info!.subtitles[subIndex]?.id === g.id;
        return (
          <button onClick={(e) => { e.stopPropagation(); if (!shown) setSubIndex(info!.subtitles.indexOf(g)); }} data-player-ui className="absolute right-4 top-20 z-10 flex items-center gap-2 rounded-full border border-violet-400/30 bg-black/70 px-3 py-1.5 text-xs backdrop-blur" aria-label="Automatic subtitles are being generated">
            <Sparkles className="size-3.5 text-violet-300" /> AI subtitles {Math.round((g.progress ?? 0) * 100)}%{!shown && <span className="font-semibold text-violet-300">· show</span>}
          </button>
        );
      })()}

      {flash && (
        <div key={flash.n} className={clsx("pointer-events-none absolute inset-y-0 flex w-1/3 items-center justify-center", flash.side === "left" ? "left-0" : "right-0")} aria-hidden>
          <span className="flex flex-col items-center gap-1 rounded-full bg-black/50 px-5 py-4 text-sm font-semibold backdrop-blur">{flash.side === "left" ? <RotateCcw className="size-7" /> : <RotateCw className="size-7" />}{flash.secs} s</span>
        </div>
      )}
      {note && <div role="status" className="pointer-events-none absolute left-1/2 top-24 z-10 -translate-x-1/2 rounded-full bg-black/70 px-4 py-2 text-sm font-semibold backdrop-blur">{note}</div>}

      {busy && !error && !(touch && showUi && info) && <div className="pointer-events-none absolute inset-0 flex items-center justify-center"><Loader2 className="size-14 animate-spin text-white/90 drop-shadow" /></div>}

      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/85 px-6 text-center">
          <AlertTriangle className="size-12 text-amber-400" />
          <p className="max-w-lg text-lg">{error}</p>
          <div className="flex gap-3">
            {mode !== "hls" && !torrent && !web && <button onClick={() => { setError(""); startAtRef.current = position() || null; setForceHls(true); }} className="btn-primary rounded-lg px-5 py-2.5 font-semibold">Try server transcode</button>}
            <button onClick={back} className="rounded-lg border border-white/20 px-5 py-2.5 font-semibold hover:bg-white/10">Go back</button>
          </div>
        </div>
      )}
      {!info && !error && <div className="absolute inset-0 flex items-center justify-center"><Loader2 className="size-14 animate-spin text-white/80" /></div>}

      <AnimatePresence>
        {showUi && info && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} className="pointer-events-none absolute inset-0">
            <div data-player-ui data-fixed className="pointer-events-auto absolute inset-x-0 top-0 flex items-center gap-3 bg-gradient-to-b from-black/85 to-transparent pb-10 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[max(1rem,env(safe-area-inset-top))] sm:gap-4 sm:px-5 sm:pt-5" onClick={(e) => e.stopPropagation()}>
              <button onClick={back} aria-label="Back" className="rounded-full p-2 transition hover:bg-white/15"><ArrowLeft className="size-7" /></button>
              <div className="min-w-0">
                <p className="truncate text-lg font-semibold">{info.title}</p>
                {info.subtitle && <p className="truncate text-sm text-white/70">{info.subtitle}</p>}
              </div>
              <span title={detail} className="ml-auto hidden max-w-md truncate rounded-md bg-white/10 px-2.5 py-1 text-xs text-white/80 sm:block">{mode === "direct" ? "Direct play" : mode === "mediabunny" ? "Mediabunny" : web ? "HLS" : "Transcoding"} · {detail}</span>
            </div>

            {touch && !error ? (
              <div data-player-ui className="pointer-events-auto absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-8" onClick={(e) => e.stopPropagation()}>
                <button onClick={() => seekBy(-10)} aria-label="Back 10 seconds" className="flex size-14 items-center justify-center rounded-full bg-black/40 backdrop-blur active:bg-white/20"><RotateCcw className="size-7" /></button>
                <button onClick={toggle} aria-label={playing ? "Pause" : "Play"} className="flex size-[4.5rem] items-center justify-center rounded-full bg-black/55 backdrop-blur active:bg-white/20">{busy ? <Loader2 className="size-9 animate-spin" /> : playing ? <Pause className="size-9 fill-white" /> : <Play className="size-9 fill-white" />}</button>
                <button onClick={() => seekBy(10)} aria-label="Forward 10 seconds" className="flex size-14 items-center justify-center rounded-full bg-black/40 backdrop-blur active:bg-white/20"><RotateCw className="size-7" /></button>
              </div>
            ) : !playing && !busy && !error && (
              <button onClick={(e) => { e.stopPropagation(); toggle(); }} aria-label="Play" className="pointer-events-auto absolute left-1/2 top-1/2 flex size-20 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 backdrop-blur transition hover:scale-110">
                <Play className="size-10 fill-white" />
              </button>
            )}

            {nearEnd && info.next && nextIn === null && (
              <button onClick={(e) => { e.stopPropagation(); setNextIn(0); }} className="pointer-events-auto absolute bottom-28 right-6 flex items-center gap-2 rounded-lg border border-white/30 bg-black/70 px-5 py-3 font-semibold backdrop-blur hover:bg-white hover:text-black">
                <SkipForward className="size-5" /> Next: {info.next.label}
              </button>
            )}

            <div ref={barRef} data-player-ui data-fixed className="pointer-events-auto absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] pt-16" onClick={(e) => e.stopPropagation()}>
              <SeekBar time={time} duration={duration} buffered={buffered} touch={touch} onScrub={scrubTo} onSeek={seekTo} />

              <div className="flex items-center gap-1.5 sm:gap-3">
                {!touch && <IconBtn label={playing ? "Pause" : "Play"} onClick={toggle}>{playing ? <Pause className="size-7 fill-white" /> : <Play className="size-7 fill-white" />}</IconBtn>}
                {!touch && <IconBtn label="Back 10 seconds" onClick={() => seekBy(-10)}><RotateCcw className="size-6" /></IconBtn>}
                {!touch && <IconBtn label="Forward 10 seconds" onClick={() => seekBy(10)}><RotateCw className="size-6" /></IconBtn>}
                <div className={clsx("group/vol flex items-center", touch && "hidden")}>
                  <IconBtn label={muted ? "Unmute" : "Mute"} onClick={() => { const v = videoRef.current; if (v) v.muted = !v.muted; }}>
                    {muted || volume === 0 ? <VolumeX className="size-6" /> : volume < 0.5 ? <Volume1 className="size-6" /> : <Volume2 className="size-6" />}
                  </IconBtn>
                  <input type="range" min={0} max={1} step={0.02} value={muted ? 0 : volume} aria-label="Volume" onChange={(e) => { const v = videoRef.current; if (v) { v.muted = false; v.volume = Number(e.target.value); } }} className="rift-range hidden w-0 opacity-0 transition-all group-hover/vol:w-24 group-hover/vol:opacity-100 sm:block" style={{ ["--track" as string]: "#ffffff55" }} />
                </div>
                <span className="ml-1 whitespace-nowrap text-sm tabular-nums text-white/90">{fmt(time)} <span className="text-white/50">/ {fmt(duration)}</span></span>

                <div className="ml-auto flex items-center sm:gap-2">
                  {info.next && <IconBtn label="Next episode" onClick={() => setNextIn(0)}><SkipForward className="size-6" /></IconBtn>}
                  <MenuBtn icon={<Subtitles className="size-6" />} label="Subtitles" open={menu === "subs"} onToggle={() => setMenu(menu === "subs" ? null : "subs")} active={subIndex >= 0}>
                    <MenuItem checked={subIndex < 0} onClick={() => { chooseSub(-1); setMenu(null); }}>Off</MenuItem>
                    {info.subtitles.map((s, i) => (
                      <MenuItem key={s.id} checked={subIndex === i} onClick={() => { chooseSub(i); setMenu(null); }}>
                        {s.label}
                        {s.auto && s.status === "generating" && <span className="ml-2 text-xs text-violet-300">generating {Math.round((s.progress ?? 0) * 100)}%</span>}
                        {s.auto && s.status === "failed" && <span className="ml-2 text-xs text-amber-300" title={s.note}>failed</span>}
                      </MenuItem>
                    ))}
                    {!info.subtitles.length && !info.ai?.mayStart && <p className="px-4 py-2 text-xs text-white/50">No subtitles available</p>}
                    {!torrent && !web && info.ai?.mayStart && (
                      <div className="border-t border-white/10 py-1">
                        <p className="px-4 pt-1 text-[11px] font-semibold uppercase tracking-wide text-white/50">Generate with AI</p>
                        <button disabled={aiBusy} onClick={() => void startAi(false)} className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-violet-300 hover:bg-white/10 disabled:opacity-50"><Sparkles className="size-4" /> Spoken language</button>
                        <button disabled={aiBusy} onClick={() => void startAi(true)} className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-violet-300 hover:bg-white/10 disabled:opacity-50"><Languages className="size-4" /> Translate to English</button>
                        {aiMsg && <p role="alert" className="max-w-56 whitespace-normal px-4 py-1 text-xs text-red-300">{aiMsg}</p>}
                      </div>
                    )}
                    {!torrent && !web && !info.ai?.available && !info.subtitles.some((s) => s.auto) && info.ai?.reason && !info.subtitles.length && <p className="max-w-56 whitespace-normal px-4 py-2 text-[11px] text-white/40">{info.ai.reason}</p>}
                    <button onClick={() => { setMenu(null); setSubPanel(true); }} className="flex w-full items-center gap-2 whitespace-nowrap border-t border-white/10 px-4 py-2 text-left hover:bg-white/10 pointer-coarse:py-3"><SlidersHorizontal className="size-4" /> Size, position &amp; timing…</button>
                    {info.canFindSubtitles && !torrent && !web && (
                      <button onClick={() => { videoRef.current?.pause(); setMenu(null); setFinder(true); }} className="flex w-full items-center gap-2 whitespace-nowrap border-t border-white/10 px-4 py-2 text-left text-violet-300 hover:bg-white/10"><Search className="size-4" /> Find online…</button>
                    )}
                  </MenuBtn>
                  <MenuBtn icon={<AudioLines className="size-6" />} label="Audio" open={menu === "audio"} onToggle={() => setMenu(menu === "audio" ? null : "audio")}>
                    {info.audio.map((a, i) => (
                      <MenuItem key={a.index} checked={audioOrdinal === i} onClick={() => { startAtRef.current = position() || null; setAudioOrdinal(i); if (a.language) savePrefs({ audio: a.language }); setMenu(null); }}>
                        {langName(a.language) ?? a.title ?? `Track ${i + 1}`} <span className="text-white/50">· {codecLabel(a.codec)}{a.channels ? ` ${a.channels === 6 ? "5.1" : a.channels === 8 ? "7.1" : a.channels === 2 ? "2.0" : a.channels + "ch"}` : ""}</span>
                      </MenuItem>
                    ))}
                  </MenuBtn>
                  {(!torrent && !web || (web && info.hls)) && <MenuBtn icon={<Settings className="size-6" />} label="Quality" open={menu === "quality"} onToggle={() => setMenu(menu === "quality" ? null : "quality")}>
                    {mode !== "hls" && <MenuItem checked={quality === "auto"} onClick={() => pickQuality("auto")}>Original{info.video ? ` (${info.video.height}p)` : ""}</MenuItem>}
                    {mode === "hls" && <MenuItem checked={quality === "auto"} onClick={() => pickQuality("auto")}>Auto</MenuItem>}
                    {(mode === "hls" && heights.length ? heights : info.ladder.filter((h) => !info.video || h <= info.video.height)).map((h) => (
                      <MenuItem key={h} checked={quality === h} onClick={() => pickQuality(h)}>{h}p{mode !== "hls" && <span className="text-white/50"> · server transcode</span>}</MenuItem>
                    ))}
                  </MenuBtn>}
                  <MenuBtn icon={<Gauge className="size-6" />} label="Playback speed" open={menu === "speed"} onToggle={() => setMenu(menu === "speed" ? null : "speed")}>
                    {SPEEDS.map((s) => <MenuItem key={s} checked={speed === s} onClick={() => { setSpeed(s); setMenu(null); }}>{s === 1 ? "Normal" : `${s}×`}</MenuItem>)}
                  </MenuBtn>
                  <IconBtn label="Fullscreen" onClick={toggleFull}>{full ? <Minimize className="size-6" /> : <Maximize className="size-6" />}</IconBtn>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {info?.canFindSubtitles && (
        <SubtitleFinder
          fileId={fileId} title={info.title} open={finder} onClose={() => setFinder(false)}
          onAdded={(sub) => { const n = info.subtitles.length; setInfo((i) => (i ? { ...i, subtitles: [...i.subtitles, { id: sub.id, label: sub.label, language: sub.language ?? undefined, isDefault: false }] } : i)); setSubIndex(n); }}
        />
      )}
    </div>
  );
}

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return <button aria-label={label} title={label} onClick={onClick} className="rounded-full p-2 text-white transition hover:scale-110 hover:bg-white/15 pointer-coarse:p-2.5">{children}</button>;
}

function MenuBtn({ icon, label, open, onToggle, active, children }: { icon: React.ReactNode; label: string; open: boolean; onToggle: () => void; active?: boolean; children: React.ReactNode }) {
  return (
    <div className="sm:relative">
      <button aria-label={label} title={label} aria-expanded={open} onClick={(e) => { e.stopPropagation(); onToggle(); }} className={clsx("rounded-full p-2 transition hover:scale-110 hover:bg-white/15 pointer-coarse:p-2.5", active && "text-accent")}>{icon}</button>
      <AnimatePresence>
        {open && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }} transition={{ duration: 0.12 }} onClick={(e) => e.stopPropagation()} className="glass fixed inset-x-3 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-20 max-h-[55dvh] overflow-y-auto rounded-xl border border-white/10 py-1.5 text-sm shadow-2xl sm:absolute sm:inset-x-auto sm:bottom-full sm:right-0 sm:mb-3 sm:max-h-[min(18rem,calc(100dvh-9rem))] sm:min-w-48">
            <p className="px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/45">{label}</p>
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function MenuItem({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left hover:bg-white/10 pointer-coarse:py-3">
      <span className="w-4">{checked && <Check className="size-4 text-accent" />}</span>
      <span>{children}</span>
    </button>
  );
}
