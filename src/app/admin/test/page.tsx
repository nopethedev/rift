"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { FlaskConical, Play, Square } from "lucide-react";
import { Badge, Button, Card, Input, Select, api } from "@/components/ui";
import { ErrorNote, PageHeader } from "../parts";

interface Step { id: string; title: string; state: "pending" | "running" | "pass" | "fail" | "info"; detail: string; cache: "hit" | "miss" | null }
interface Frame { seq: number; url: string; data: string; stepId: string }
interface ServerTry { name: string; adapter: string | null; outcome: "pending" | "running" | "resolved" | "failed"; reason: string; mediaHost: string | null }
interface Run {
  id: string; input: { id: string; type: "movie" | "tv"; season?: number; episode?: number };
  running: boolean; startedAt: number; finishedAt: number | null; steps: Step[]; servers: ServerTry[];
  outcome: string | null; error: string | null; frames: number; stepFrames: Frame[]; summary: string | null;
}
interface Resp { run: Run | null; frames: Frame[] }

const TONE = { pass: "green", fail: "red", running: "accent", pending: "default", info: "default" } as const;
const LABEL = { pass: "pass", fail: "fail", running: "running", pending: "pending", info: "info" } as const;
const ROW_TONE = { resolved: "green", failed: "red", running: "accent", pending: "default" } as const;
/** The two steps that open a browser (step 2 opens one per row, step 3 keeps the winner's). */
const BROWSER_STEPS = new Set(["adapter", "capture"]);

export default function TestModePage() {
  const [id, setId] = useState("tt0241527");
  const [type, setType] = useState<"movie" | "tv">("movie");
  const [season, setSeason] = useState(1);
  const [episode, setEpisode] = useState(1);
  const [pageUrl, setPageUrl] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const seq = useRef(0);
  const running = !!run?.running;
  // The step that owns the browser right now; after the run, the step that owns the newest kept frame.
  const active = run?.steps.find((s) => s.state === "running") ?? null;
  const stepFrames = run?.stepFrames ?? [];
  const activeFrame = active ? stepFrames.find((f) => f.stepId === active.id) ?? null : null;
  const lastStepFrame = stepFrames.at(-1) ?? null;
  const shown = active ? activeFrame : lastStepFrame ?? frame;
  const stepFrameOf = (stepId: string) => stepFrames.find((f) => f.stepId === stepId) ?? null;

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/admin/webdl-test?after=${seq.current}`, { cache: "no-store" });
      const j = (await r.json()) as Resp & { error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setRun(j.run);
      const last = j.frames.at(-1);
      if (last) {
        seq.current = last.seq;
        setFrame(last);
      }
    } catch (e) {
      setErr((e as Error).message);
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

  const start = async () => {
    setErr("");
    setBusy(true);
    try {
      seq.current = 0;
      setFrame(null);
      await api("/api/admin/webdl-test", { method: "POST", body: { id: id.trim(), type, season: type === "tv" ? season : undefined, episode: type === "tv" ? episode : undefined, pageUrl: pageUrl.trim() || undefined } });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };

  const stop = async () => {
    setErr("");
    try {
      await api("/api/admin/webdl-test", { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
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
                          <button type="button" onClick={() => setFrame(stepFrame)} className="shrink-0 overflow-hidden rounded border border-line" title="Show this step in the browser panel">
                            <img alt={`${s.title}: last frame`} src={`data:image/jpeg;base64,${stepFrame.data}`} className="h-10 w-16 object-cover" />
                          </button>
                        ) : null}
                        <span className="text-xs text-muted">
                          {stepFrame
                            ? "browser seen in the panel"
                            : s.state === "pending"
                              ? "nothing to show yet"
                              : BROWSER_STEPS.has(s.id)
                                ? "the browser is starting"
                                : "no browser for this step"}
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
                    <span className="col-span-2 break-words text-muted sm:col-span-1">{s.mediaHost ? `${s.mediaHost} · ` : ""}{s.reason}</span>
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
            {shown ? (
              <img alt="Browser frame" src={`data:image/jpeg;base64,${shown.data}`} className="size-full object-contain" />
            ) : (
              <div className="flex size-full items-center justify-center px-6 text-center text-sm text-muted">
                {active && BROWSER_STEPS.has(active.id) && running
                  ? "The browser is starting: the first frame appears here."
                  : active
                  ? `No browser for this step (${active.title}): there is nothing to show here.`
                  : running
                    ? "The browser has not sent a frame yet."
                    : "The browser appears here while a step opens it."}
              </div>
            )}
          </div>
          <p className="truncate px-4 py-2 text-xs text-muted" title={shown?.url}>{shown?.url ?? "No page open"}</p>
        </Card>
      </div>
      {run && !run.running && run.summary && (
        <p className="mt-4 text-xs text-muted">{run.summary}</p>
      )}
    </>
  );
}
