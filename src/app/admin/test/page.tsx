"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Crosshair, FlaskConical, Play, Square, Trash2 } from "lucide-react";
import { Badge, Button, Card, Input, Select, api } from "@/components/ui";
import { ErrorNote, PageHeader } from "../parts";
import { framePoint, panelFrameText, stepFrameText } from "./frame-text";
import type { SelfCheckView } from "@/server/webdl/selfcheck";
import { SelfCheckBody, selfCheckTone } from "./selfcheck-view";

interface Step { id: string; title: string; state: "pending" | "running" | "pass" | "fail" | "info"; detail: string; cache: "hit" | "miss" | null }
interface Frame { seq: number; url: string; data: string; stepId: string }
interface ServerTry { name: string; adapter: string | null; outcome: "pending" | "running" | "resolved" | "failed"; reason: string; mediaHost: string | null; pageUrl: string | null; calibration: "challenge" | "extract" | null }
interface Run {
  id: string; input: { id: string; type: "movie" | "tv"; season?: number; episode?: number };
  running: boolean; startedAt: number; finishedAt: number | null; steps: Step[]; servers: ServerTry[];
  outcome: string | null; error: string | null; frames: number; stepFrames: Frame[]; stepFrameErrors: Array<{ stepId: string; error: string }>; summary: string | null;
}
interface SavedCalibration { id: string; host: string; domain: string; pattern: string; purpose: "challenge" | "extract"; x: number; y: number; width: number; height: number; uses: number; createdAt: string; lastUsedAt: string | null }
interface Calibration { active: boolean; host: string | null; pageUrl: string | null; purpose: "challenge" | "extract" | null; waiting: boolean; clicked: boolean; frame: { data: string; url: string } | null; outcome: "running" | "saved" | "failed" | "stopped" | null; note: string | null; error: string | null; saved: SavedCalibration | null }
interface Resp { run: Run | null; frames: Frame[]; calibration: Calibration | null }

const TONE = { pass: "green", fail: "red", running: "accent", pending: "default", info: "default" } as const;
const LABEL = { pass: "pass", fail: "fail", running: "running", pending: "pending", info: "info" } as const;
const ROW_TONE = { resolved: "green", failed: "red", running: "accent", pending: "default" } as const;
/** The steps that open a browser: the source (only when the source is challenged), step 2 per row, step 3 the winner's. */
const BROWSER_STEPS = new Set(["source", "adapter", "capture"]);

/**
 * A request to Rift's own admin API that never got an answer names the URL the page tried and the browser's own cause,
 * instead of only "Network error when attempting to fetch resource".
 */
function reachError(url: string, e: unknown): string {
  const cause = e instanceof Error ? e.message : String(e);
  if (e instanceof TypeError || (e as { network?: unknown } | null)?.network) {
    return `Could not reach the Rift server at ${url} — ${cause}. Check the page connection and that Rift is running.`;
  }
  return cause;
}

export default function TestModePage() {
  const [id, setId] = useState("tt0241527");
  const [type, setType] = useState<"movie" | "tv">("movie");
  const [season, setSeason] = useState(1);
  const [episode, setEpisode] = useState(1);
  const [pageUrl, setPageUrl] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  /** A frame the admin picked from a step's thumbnail: the panel shows that step again, not the last one. */
  const [picked, setPicked] = useState<Frame | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [calib, setCalib] = useState<Calibration | null>(null);
  const [saved, setSaved] = useState<SavedCalibration[]>([]);
  /** The source page he wants to calibrate: the full `/l` link, or just the source domain. Empty = the key seen last. */
  const [sourcePage, setSourcePage] = useState("");
  const [selfCheck, setSelfCheck] = useState<SelfCheckView | null>(null);
  const [scBusy, setScBusy] = useState(false);
  /**
   * The point the admin tapped on a waiting frame; it goes in only when Send this click is pressed. `left`/`top` are pixels
   * inside the frame box, so the marker sits on the very spot of a letterboxed picture too.
   */
  const [pick, setPick] = useState<{ x: number; y: number; width: number; height: number; left: number; top: number } | null>(null);
  const [sending, setSending] = useState(false);
  const seq = useRef(0);
  const running = !!run?.running || !!calib?.active;
  // The step that owns the browser right now; after the run, the step that owns the newest kept frame.
  const active = run?.steps.find((s) => s.state === "running") ?? null;
  const stepFrames = run?.stepFrames ?? [];
  const stepFrameErrors = run?.stepFrameErrors ?? [];
  const frameErrorOf = (stepId: string) => stepFrameErrors.find((e) => e.stepId === stepId)?.error ?? null;
  const activeFrame = active ? stepFrames.find((f) => f.stepId === active.id) ?? null : null;
  const lastStepFrame = stepFrames.at(-1) ?? null;
  const shown = picked ?? (active ? activeFrame : lastStepFrame ?? frame);
  const stepFrameOf = (stepId: string) => stepFrames.find((f) => f.stepId === stepId) ?? null;

  // A new step or a new run brings the live picture back: a picked frame never hides the browser that is working.
  useEffect(() => setPicked(null), [active?.id, run?.id]);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/admin/webdl-test?after=${seq.current}`, { cache: "no-store" });
      const j = (await r.json()) as Resp & { error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setRun(j.run);
      setCalib(j.calibration ?? null);
      const last = j.frames.at(-1);
      if (last) {
        seq.current = last.seq;
        setFrame(last);
      }
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test", e));
    }
  }, []);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await load();
      if (!stop) timer = setTimeout(tick, runningRef.current ? 250 : 3000);
    };
    const runningRef = { current: running };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [load, running]);

  // The self check runs on the server; this page only polls it, so a long check never blocks the rest of the page.
  const loadSelfCheck = useCallback(async () => {
    try {
      const r = await fetch("/api/admin/webdl-test/selfcheck", { cache: "no-store" });
      const j = (await r.json()) as { selfCheck?: SelfCheckView; error?: string };
      if (r.ok && j.selfCheck) setSelfCheck(j.selfCheck);
    } catch {
      // A failed poll must not break the test page: the next poll tries again.
    }
  }, []);

  useEffect(() => {
    void loadSelfCheck();
  }, [loadSelfCheck]);

  useEffect(() => {
    if (!selfCheck?.running) return;
    const timer = setInterval(() => void loadSelfCheck(), 1500);
    return () => clearInterval(timer);
  }, [selfCheck?.running, loadSelfCheck]);

  const startSelfCheck = async () => {
    setErr("");
    setScBusy(true);
    try {
      const r = await fetch("/api/admin/webdl-test/selfcheck", { method: "POST" });
      const j = (await r.json()) as { selfCheck?: SelfCheckView; error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      if (j.selfCheck) setSelfCheck(j.selfCheck);
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test/selfcheck", e));
    }
    setScBusy(false);
  };

  const stopSelfCheck = async () => {
    setErr("");
    try {
      const r = await fetch("/api/admin/webdl-test/selfcheck", { method: "DELETE" });
      const j = (await r.json()) as { selfCheck?: SelfCheckView; error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      if (j.selfCheck) setSelfCheck(j.selfCheck);
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test/selfcheck", e));
    }
  };

  const loadSaved = useCallback(async () => {
    try {
      const r = await fetch("/api/admin/calibrations", { cache: "no-store" });
      const j = (await r.json()) as { calibrations?: SavedCalibration[] };
      if (r.ok) setSaved(j.calibrations ?? []);
    } catch {
      // The list is a convenience: a failed fetch must not break the test page.
    }
  }, []);

  useEffect(() => {
    void loadSaved();
  }, [loadSaved]);

  // A calibration that was just saved belongs in the list at once.
  useEffect(() => {
    if (calib?.outcome === "saved") void loadSaved();
  }, [calib?.outcome, calib?.saved?.id, loadSaved]);

  // A tap only places the click; Send this click puts it in the live browser. A wrong tap costs nothing, and the page
  // stays open, so a second point can be tried while time is left.
  const pickFrame = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!calib?.active || !calib.waiting) return;
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    const box = img.parentElement?.getBoundingClientRect();
    const { x, y } = framePoint(e.clientX, e.clientY, rect);
    setPick({
      x,
      y,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      left: rect.left - (box?.left ?? 0) + x * rect.width,
      top: rect.top - (box?.top ?? 0) + y * rect.height,
    });
  };

  const sendClick = async () => {
    if (!pick) return;
    setSending(true);
    setErr("");
    try {
      const r = await fetch("/api/admin/webdl-test/calibrate", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ x: pick.x, y: pick.y, width: pick.width, height: pick.height }),
      });
      const j = (await r.json()) as Calibration & { error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setCalib(j);
      setPick(null);
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test/calibrate", e));
    }
    setSending(false);
  };

  // The wait is over: a point picked for it must not sit on the next page.
  useEffect(() => {
    if (!calib?.waiting) setPick(null);
  }, [calib?.waiting]);

  const calibrate = async (host: string, url: string, purpose: "challenge" | "extract") => {
    setErr("");
    try {
      const r = await fetch("/api/admin/webdl-test/calibrate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ host, pageUrl: url, purpose }),
      });
      const j = (await r.json()) as Calibration & { error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setCalib(j);
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test/calibrate", e));
    }
  };

  const stopCalibration = async () => {
    try {
      const r = await fetch("/api/admin/webdl-test/calibrate", { method: "DELETE" });
      setCalib((await r.json()) as Calibration);
      await loadSaved();
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test/calibrate", e));
    }
  };

  const removeCalibration = async (id: string) => {
    try {
      const r = await fetch(`/api/admin/calibrations?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await loadSaved();
    } catch (e) {
      setErr(reachError(`/api/admin/calibrations?id=${encodeURIComponent(id)}`, e));
    }
  };

  const start = async () => {
    setErr("");
    setBusy(true);
    try {
      seq.current = 0;
      setFrame(null);
      await api("/api/admin/webdl-test", { method: "POST", body: { id: id.trim(), type, season: type === "tv" ? season : undefined, episode: type === "tv" ? episode : undefined, pageUrl: pageUrl.trim() || undefined } });
      await load();
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test", e));
    }
    setBusy(false);
  };

  const stop = async () => {
    setErr("");
    try {
      await api("/api/admin/webdl-test", { method: "DELETE" });
      await load();
    } catch (e) {
      setErr(reachError("/api/admin/webdl-test", e));
    }
  };

  return (
    <>
      <PageHeader
        title="Test mode"
        subtitle="Look up a real source, open the host page in a visible browser and prove the media URL plays. One run at a time."
        actions={running ? <Button variant="secondary" onClick={stop}><Square className="size-4" /> Stop</Button> : null}
      />
      <Card className="mb-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-44 flex-1"><Input label="IMDb or TMDb id" value={id} onChange={(e) => setId(e.target.value)} placeholder="tt0241527" /></div>
          <div className="w-32"><Select label="Type" value={type} onChange={(e) => setType(e.target.value as "movie" | "tv")}><option value="movie">Movie</option><option value="tv">TV</option></Select></div>
          {type === "tv" && (
            <>
              <div className="w-24"><Input label="Season" type="number" min={1} value={season} onChange={(e) => setSeason(Number(e.target.value))} /></div>
              <div className="w-24"><Input label="Episode" type="number" min={1} value={episode} onChange={(e) => setEpisode(Number(e.target.value))} /></div>
            </>
          )}
          <Button onClick={start} loading={busy} disabled={running || !id.trim()}><Play className="size-4" /> Run test</Button>
        </div>
        <div className="mt-3"><Input label="Host page URL (optional)" value={pageUrl} onChange={(e) => setPageUrl(e.target.value)} placeholder="https://streamtape.com/e/…" hint="Leave empty to ask the source for a link. Fill it to open this host page when the source link call is blocked." /></div>
        <p className="mt-2 text-xs text-muted">Default: Harry Potter and the Sorcerer&apos;s Stone (<code className="rounded bg-black/40 px-1">tt0241527</code>). Limit: 3 minutes, then the browser is closed.</p>
      </Card>
      <ErrorNote msg={err} />
      <div className="mt-4 grid gap-4 lg:grid-cols-[1.1fr_1fr]">
        <Card>
          <h2 className="mb-3 flex items-center gap-2 font-semibold"><FlaskConical className="size-4 text-accent" /> Steps</h2>
          {!run ? (
            <p className="text-sm text-muted">No run yet. Press <span className="text-violet-300">Run test</span> to ask the real source and open the host page.</p>
          ) : (
            <ol className="space-y-3">
              {run.steps.map((s, i) => {
                const stepFrame = stepFrameOf(s.id);
                return (
                  <li key={s.id} className="flex gap-3">
                    <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-white/10 text-xs font-bold tabular-nums">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {s.title}
                        <Badge tone={TONE[s.state]}>{LABEL[s.state]}</Badge>
                        {s.cache && <Badge tone={s.cache === "hit" ? "green" : "amber"}>cache {s.cache}</Badge>}
                      </p>
                      {s.detail && <p className="mt-0.5 break-words text-xs text-muted">{s.detail}</p>}
                      <div className="mt-1 flex items-center gap-2">
                        {stepFrame ? (
                          <button type="button" onClick={() => setPicked(stepFrame)} className="shrink-0 overflow-hidden rounded border border-line" title="Show this step in the browser panel">
                            <img alt={`${s.title}: last frame`} src={`data:image/jpeg;base64,${stepFrame.data}`} className="h-10 w-16 object-cover" />
                          </button>
                        ) : null}
                        <span className="text-xs text-muted">
                          {stepFrameText({
                            hasFrame: !!stepFrame,
                            error: frameErrorOf(s.id),
                            state: s.state,
                            opensBrowser: BROWSER_STEPS.has(s.id),
                          })}
                        </span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          {run && run.servers.length > 0 && (
            <div className="mt-4 border-t border-line pt-3">
              <p className="mb-2 text-sm font-medium">Servers tried ({run.servers.length})</p>
              <div className="divide-y divide-line rounded-lg border border-line">
                {run.servers.map((s, i) => (
                  <div key={`${s.name}-${i}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 px-3 py-2 text-xs sm:grid-cols-[minmax(0,9rem)_5rem_minmax(0,1fr)]">
                    <span className="truncate font-medium" title={s.name}>{s.name}{s.adapter ? <span className="text-muted"> · {s.adapter}</span> : null}</span>
                    <Badge tone={ROW_TONE[s.outcome]} className="justify-self-start">{s.outcome}</Badge>
                    <div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-1">
                      <span className="min-w-0 break-words text-muted">{s.mediaHost ? `${s.mediaHost} · ` : ""}{s.reason}</span>
                      {s.outcome === "failed" && s.pageUrl && s.calibration ? (
                        <Button
                          variant="secondary"
                          onClick={() => calibrate(s.adapter ?? "", s.pageUrl!, s.calibration!)}
                          disabled={!!calib?.active}
                          title="Open this host page, paused, and click the frame yourself"
                        >
                          <Crosshair className="size-3.5" /> calibrate
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {run && !run.running && (
            <p className="mt-4 border-t border-line pt-3 text-sm">
              Outcome: <Badge tone={run.outcome === "passed" ? "green" : run.outcome === "failed" ? "red" : "amber"}>{run.outcome ?? "unknown"}</Badge>
              {run.error && <span className="ml-2 text-red-300">{run.error}</span>}
            </p>
          )}
        </Card>
        <Card className="!p-0 overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3">
            <h2 className="font-semibold">Live browser{active ? <span className="ml-2 text-sm font-normal text-muted">· {active.title}</span> : null}</h2>
            <Badge tone={running ? "accent" : "default"}>{running ? "live" : run ? "last frame" : "idle"}</Badge>
          </div>
          <div className="aspect-video border-y border-line bg-black/50">
            {calib?.active && calib.frame ? (
              <div
                title={calib.waiting ? "Click the captcha tick box, or the element that starts the video" : "The browser is working"}
                className={`relative flex size-full items-center justify-center ${calib.waiting ? "cursor-crosshair" : "cursor-default"}`}
              >
                {/* The handler sits on the image, so the fraction is measured on the frame itself, not on its box. */}
                <img
                  alt="Calibration frame"
                  src={`data:image/jpeg;base64,${calib.frame.data}`}
                  onClick={pickFrame}
                  className="max-h-full max-w-full touch-manipulation select-none"
                />
                {pick && (
                  <span
                    aria-hidden
                    style={{ left: pick.left, top: pick.top }}
                    className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-300 bg-amber-300/30"
                  />
                )}
              </div>
            ) : shown?.data ? (
              <img alt="Browser frame" src={`data:image/jpeg;base64,${shown.data}`} className="size-full object-contain" />
            ) : (
              <div className="flex size-full items-center justify-center px-6 text-center text-sm text-muted">
                {panelFrameText({
                  running,
                  activeTitle: active?.title ?? null,
                  activeOpensBrowser: !!active && BROWSER_STEPS.has(active.id),
                  reason: frameErrorOf(active?.id ?? "adapter"),
                })}
              </div>
            )}
          </div>
          <p className="flex min-w-0 items-center gap-2 px-4 py-2 text-xs text-muted">
            {running && shown?.data ? <Badge tone="accent">live</Badge> : null}
            <span className="truncate" title={calib?.pageUrl ?? shown?.url}>
              {calib?.active ? `${calib.pageUrl} · ${calib.purpose}` : shown?.url ?? "No page open"}
            </span>
          </p>
          {calib?.active && (
            <div className="border-t border-line px-4 py-3 text-xs text-muted">
              <p className="flex flex-wrap items-center gap-2">
                <Badge tone={calib.waiting ? "accent" : "default"}>{calib.waiting ? "waiting for your click" : calib.outcome ?? "running"}</Badge>
                {calib.note}
              </p>
              {calib.waiting && (
                <div className="mt-2 space-y-2 rounded-lg border border-amber-400/40 bg-black/40 p-3">
                  <p className="text-sm font-semibold text-white">Rift needs one click</p>
                  <p className="text-muted">Tap the spot on the frame: the tick box of the challenge, or the element that starts the video. Then press Send this click.</p>
                  <Button className="w-full" onClick={sendClick} loading={sending} disabled={!pick}>
                    {pick ? "Send this click" : "Tap the frame where the video should start"}
                  </Button>
                </div>
              )}
              {calib.error && <p className="mt-1 text-red-300">{calib.error}</p>}
              {calib.saved && <p className="mt-1">Saved: {calib.saved.pattern} · {calib.saved.purpose}</p>}
              <Button variant="secondary" className="mt-2" onClick={stopCalibration}><Square className="size-4" /> Stop</Button>
            </div>
          )}
          {calib && !calib.active && (calib.note || calib.error) && (
            <p className="border-t border-line px-4 py-3 text-xs text-muted">
              {calib.error ? <span className="text-red-300">{calib.error}</span> : calib.note}
              {calib.saved ? <span> · saved {calib.saved.pattern} ({calib.saved.purpose})</span> : null}
            </p>
          )}
        </Card>
      </div>
      {run && !run.running && run.summary && (
        <p className="mt-4 text-xs text-muted">{run.summary}</p>
      )}
      <Card className="mt-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 font-semibold"><Activity className="size-4 text-accent" /> Self check</h2>
          <div className="flex items-center gap-2">
            <Badge tone={selfCheckTone(selfCheck).tone}>{selfCheckTone(selfCheck).label}</Badge>
            {selfCheck?.running ? (
              <Button variant="secondary" onClick={stopSelfCheck}><Square className="size-4" /> Stop</Button>
            ) : (
              <Button onClick={startSelfCheck} loading={scBusy}><Play className="size-4" /> Run self check</Button>
            )}
          </div>
        </div>
        <p className="mb-3 text-xs text-muted">
          Runs the repo&apos;s own fixture host in a real browser: the full job, a seek, the page that never clears, a saved
          click, and a frame at each step. It needs no internet and no working host. Limit: 6 minutes, then it stops.
        </p>
        <SelfCheckBody view={selfCheck} />
      </Card>
      <Card className="mt-4">
        <h2 className="mb-3 flex items-center gap-2 font-semibold"><Crosshair className="size-4 text-accent" /> Saved calibrations</h2>
        {/* The source page has no host row, so this is the only place it can be opened before it fails. */}
        <div className="mb-3 rounded-lg border border-line p-3">
          <p className="text-sm font-medium">Calibrate the source page</p>
          <p className="mb-2 mt-1 text-xs text-muted">
            The source page shows a Cloudflare box before any host exists. Paste its <code className="rounded bg-black/40 px-1">/l</code>{" "}
            link, or type just the source domain, then tap the box on the frame. The click is saved as a source calibration.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-56 flex-1">
              <Input
                label="Source page link or domain"
                value={sourcePage}
                onChange={(e) => setSourcePage(e.target.value)}
                placeholder="https://primesrc.me/api/v1/l?key=… or primesrc.me"
                hint="Leave empty to open the source page with the key Rift saw last."
              />
            </div>
            <Button
              variant="secondary"
              onClick={() => calibrate("source", sourcePage, "challenge")}
              disabled={!!calib?.active}
              title="Open the source page, paused, and click the Cloudflare box yourself"
            >
              <Crosshair className="size-4" /> Calibrate source
            </Button>
          </div>
        </div>
        {saved.length === 0 ? (
          <p className="text-sm text-muted">No saved clicks yet. When a host fails, press <span className="text-violet-300">calibrate</span> on its row and click the frame.</p>
        ) : (
          <div className="divide-y divide-line rounded-lg border border-line">
            {saved.map((c) => (
              <div key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 text-xs sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_6rem_auto]">
                <span className="truncate font-medium" title={c.pattern}>{c.pattern}</span>
                <span className="flex flex-wrap items-center gap-1 text-muted">
                  {c.host === "source" ? <Badge tone="amber">source page</Badge> : null}
                  {c.host} · {c.purpose} · ({c.x.toFixed(3)}, {c.y.toFixed(3)}) of {c.width}×{c.height}
                </span>
                <span className="text-muted">{c.uses} use{c.uses === 1 ? "" : "s"}</span>
                <Button variant="secondary" onClick={() => removeCalibration(c.id)} title="Delete this click"><Trash2 className="size-3.5" /> delete</Button>
              </div>
            ))}
          </div>
        )}
      </Card>
    </>
  );
}
