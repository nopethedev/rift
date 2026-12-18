"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, Crosshair, FileDown, Link2, Minimize2, Pause, Play, Plus, RefreshCw, Square, Trash2, Upload } from "lucide-react";
import { usePoll } from "@/lib/use-poll";
import { fmtBytes, tmdbImg } from "@/lib/types";
import { Badge, Button, Card, Input, ProgressBar, Skeleton, api } from "@/components/ui";
import { ErrorNote, Modal, PageHeader } from "../parts";
import { FileSelector, type Preview, defaultSelection, fmtEta, fmtSpeed } from "../torrent-parts";
import { framePoint } from "../test/frame-text";
import { CalibrateButton, LivePage, type CalibrationView } from "../calibrations/live-panel";

/** A host page that waits for the owner's click: the live frame, and where his tap lands on it. */
interface Handoff {
  jobId: string; host: string; pageUrl: string; purpose: string; secondsLeft: number;
  state: "waiting" | "cleared" | "failed" | "timeout"; note: string; seconds: number | null;
  frame: { data: string; url: string } | null;
}

interface CompressJob {
  id: string; state: "queued" | "running" | "done" | "failed" | "cancelled"; progress: number;
  preset: "480p" | "720p" | "1080p"; outputPath: string; replace: boolean;
  sourceHeight?: number; targetHeight?: number; speed?: number; fps?: number; queuePosition?: number;
  error?: string; outputSize?: number; startedAt: number; finishedAt?: number;
}

interface D {
  id: string; infoHash: string; name: string; status: string; progress: number; size: number; downloaded: number; downloadSpeed: number; uploadSpeed: number;
  peers: number; ratio: number; eta: number | null; error?: string | null; note?: string | null; savePath: string; mediaType?: string | null; tmdbId?: number | null;
  files: { index: number; path: string; size: number; selected: boolean; progress: number }[]; art?: string | null;
  /** A video-host download (webdl): no peers, no ratio, its own speed. */
  host?: boolean;
  /** The page this host row opened, and its host adapter: the calibrate action uses them. */
  pageUrl?: string | null;
  hostId?: string | null;
  /** Set while a host page waits for the owner's click (null otherwise). */
  handoff?: Handoff | null;
  /** Latest compression job for this row, from the worker. */
  compress?: CompressJob | null;
}

const TONE: Record<string, "green" | "accent" | "amber" | "red" | "default"> = { downloading: "accent", waiting: "amber", completed: "green", imported: "green", seeding: "green", paused: "amber", error: "red", metadata: "amber", queued: "default", importing: "accent", interrupted: "amber" };

export default function DownloadsPage() {
  const { data, loading, reload } = usePoll<{ downloads: D[] }>("/api/admin/downloads", 2000);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState("");
  const act = async (fn: () => Promise<unknown>) => { setErr(""); try { await fn(); await reload(); } catch (e) { setErr((e as Error).message); } };

  const totals = data?.downloads.reduce((a, d) => ({ down: a.down + d.downloadSpeed, up: a.up + d.uploadSpeed }), { down: 0, up: 0 });
  return (
    <>
      <PageHeader
        title="Downloads"
        subtitle={totals ? `↓ ${fmtSpeed(totals.down)}  ↑ ${fmtSpeed(totals.up)}` : "WebTorrent download manager"}
        actions={
          <>
            <Link
              href="/admin/calibrations"
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/10 bg-white/10 px-4 py-2.5 text-sm font-semibold text-white transition select-none hover:bg-white/20"
            >
              <Crosshair className="size-4" /> Calibrations
            </Link>
            <Button onClick={() => setAdding(true)}><Plus className="size-4" /> Add torrent</Button>
          </>
        }
      />
      <p className="-mt-3 mb-5 text-xs text-muted">Only add content you own or are licensed to download. Nothing is ever downloaded automatically. A host that asks for a click is fixed from <Link href="/admin/calibrations" className="text-violet-300 hover:underline">Calibrations</Link>.</p>
      <ErrorNote msg={err} />
      <div className="mt-3 space-y-3">
        {loading && <Skeleton className="h-28" />}
        {data?.downloads.map((d) => <DownloadCard key={d.id} d={d} act={act} />)}
        {data && !data.downloads.length && <Card className="py-14 text-center text-muted">No downloads. Add a magnet link or .torrent file — or use <span className="text-violet-300">Add media</span> to search.</Card>}
      </div>
      <AddTorrent open={adding} onClose={() => setAdding(false)} onAdded={() => { setAdding(false); reload(); }} />
    </>
  );
}

function DownloadCard({ d, act }: { d: D; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [compressOpen, setCompressOpen] = useState(false);
  const [sel, setSel] = useState<Set<number> | null>(null);
  const active = ["downloading", "metadata", "queued", "waiting"].includes(d.status);
  const compressActive = d.compress?.state === "queued" || d.compress?.state === "running";
  const patch = (body: object) => act(() => api(`/api/admin/downloads/${d.id}`, { method: "PATCH", body }));
  const pct = Math.max(0, Math.min(1, d.progress));
  const art = tmdbImg(d.art, "w780");
  return (
    <Card className="relative space-y-3 overflow-hidden !p-0">
      {/* Banner as the progress indicator: the left part (= % done) is in colour, the rest is greyed out. */}
      {art ? (
        <div aria-hidden className="pointer-events-none absolute inset-0">
          <img src={art} alt="" className="absolute inset-0 size-full object-cover object-center grayscale brightness-[.4]" />
          <img src={art} alt="" style={{ clipPath: `inset(0 ${(1 - pct) * 100}% 0 0)` }} className="absolute inset-0 size-full object-cover object-center brightness-100 saturate-[1.15] transition-[clip-path] duration-700 ease-out" />
          {pct > 0 && pct < 1 && <span style={{ left: `${pct * 100}%` }} className="absolute inset-y-0 w-0.5 bg-accent shadow-[0_0_14px_2px_#8b5cf6] transition-[left] duration-700 ease-out" />}
          <div className="absolute inset-0 bg-gradient-to-r from-bg/75 via-bg/10 to-bg/45" />
        </div>
      ) : (
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-surface">
          <div style={{ width: `${pct * 100}%` }} className="h-full bg-gradient-to-r from-accent/35 to-accent/15 transition-[width] duration-700 ease-out" />
        </div>
      )}
      <div className="relative space-y-3 px-5 py-6">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold drop-shadow" title={d.name}>{d.name}</p>
          <p className="mt-0.5 text-xs text-white/70">{fmtBytes(d.downloaded)} / {fmtBytes(d.size)}{d.mediaType ? ` · linked to ${d.mediaType === "tv" ? "TV show" : "movie"}` : ""}</p>
        </div>
        <Badge tone={TONE[d.status] ?? "default"}>{d.status}</Badge>
        <div className="flex flex-wrap gap-1">
          {d.host ? <RowCalibrate id={d.id} hostId={d.hostId ?? null} /> : null}
          {d.host && (d.status === "queued" || d.status === "downloading" || d.status === "metadata") ? (
            <Button size="sm" variant="secondary" title="Cancel and delete the temp files" onClick={() => {
              if (!confirm(`Cancel "${d.name}"? Its temp files and state are deleted.`)) return;
              act(() => api(`/api/admin/downloads/${d.id}?deleteFiles=1`, { method: "DELETE" }));
            }}><Square className="size-4" /></Button>
          ) : active || d.status === "importing" ? (
            <Button size="sm" variant="secondary" onClick={() => patch({ action: "pause" })} title="Pause"><Pause className="size-4" /></Button>
          ) : d.status === "paused" || d.status === "error" || d.status === "interrupted" ? (
            <Button size="sm" variant="secondary" onClick={() => patch({ action: "resume" })} title="Resume"><Play className="size-4" /></Button>
          ) : null}
          {(d.status === "completed" || d.status === "imported" || d.status === "error") && d.progress > 0 && (
            <Button size="sm" variant="secondary" onClick={() => patch({ action: "import" })} title="Scan & match files now"><RefreshCw className="size-4" /></Button>
          )}
          {(d.status === "completed" || d.status === "imported" || d.status === "seeding") && d.progress >= 1 && (
            <Button size="sm" variant="secondary" disabled={compressActive} onClick={() => setCompressOpen(true)} title="Re-encode a smaller copy with FFmpeg">
              <Minimize2 className="size-4" /> Compress
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setOpen(!open)} title="Files"><ChevronDown className={`size-4 transition ${open ? "rotate-180" : ""}`} /></Button>
          <Button size="sm" variant="ghost" className="text-red-300" title="Remove" onClick={() => {
            if (!confirm(`Remove "${d.name}"?`)) return;
            const del = d.progress > 0 && confirm("Also delete the downloaded files from disk?\n\nOK = delete files, Cancel = keep files");
            act(() => api(`/api/admin/downloads/${d.id}?deleteFiles=${del ? 1 : 0}`, { method: "DELETE" }));
          }}><Trash2 className="size-4" /></Button>
        </div>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-xs text-white/70">
        <span className="text-lg font-bold tabular-nums text-white drop-shadow">{(d.progress * 100).toFixed(d.progress >= 1 ? 0 : 1)}%</span>
        {(d.status === "downloading" || d.status === "metadata") && (
          <>
            <span>↓ {fmtSpeed(d.downloadSpeed)}</span>{!d.host && <span>ETA {fmtEta(d.eta)}</span>}
          </>
        )}
        {d.host ? <span>web host · no peers</span> : <><span>↑ {fmtSpeed(d.uploadSpeed)}</span><span>{d.peers} peers</span><span>ratio {d.ratio.toFixed(2)}</span></>}
      </div>
      {d.note && <p className="text-xs text-muted">{d.note}</p>}
      {d.compress ? <CompressStatus d={d} act={act} /> : null}
      {d.host ? <LiveFrame id={d.id} active={active} /> : null}
      {d.handoff && d.handoff.state === "waiting" ? <HandoffPanel d={d} handoff={d.handoff} act={act} /> : null}
      {d.handoff && d.handoff.state !== "waiting" && d.handoff.note ? (
        <p className="text-xs text-muted">{d.handoff.note}</p>
      ) : null}
      {d.error && <ErrorNote msg={d.error} />}
      {open && (
        <div className="space-y-2 border-t border-line pt-3">
          <FileSelector
            files={d.files.map((f) => ({ index: f.index, path: f.path, size: f.size }))}
            selected={sel ?? new Set(d.files.filter((f) => f.selected).map((f) => f.index))}
            onChange={setSel}
          />
          {sel && <Button size="sm" onClick={() => patch({ action: "files", selectedFiles: [...sel] }).then(() => setSel(null))}>Apply file selection</Button>}
          <p className="text-xs text-muted">Saved to {d.savePath}</p>
        </div>
      )}
      </div>
      <CompressDialog d={d} open={compressOpen} onClose={() => setCompressOpen(false)} act={act} />
    </Card>
  );
}

function CompressStatus({ d, act }: { d: D; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const c = d.compress!;
  const active = c.state === "queued" || c.state === "running";
  const pct = Math.max(0, Math.min(1, c.progress));
  const base = c.outputPath.split(/[\\/]/).pop() ?? c.outputPath;
  return (
    <div className="space-y-1.5 rounded-xl border border-line bg-black/25 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={c.state === "done" ? "green" : c.state === "failed" ? "red" : c.state === "cancelled" ? "amber" : "accent"}>
          {c.state === "running" ? "compressing" : c.state}
        </Badge>
        <span className="font-semibold text-white">Compress {c.preset}</span>
        {c.state === "queued" && c.queuePosition ? <span className="text-muted">queue #{c.queuePosition}</span> : null}
        {c.state === "running" && (
          <span className="tabular-nums text-white/80">
            {Math.round(pct * 100)}%{c.speed ? ` · ${c.speed.toFixed(2)}x` : ""}{c.fps ? ` · ${Math.round(c.fps)} fps` : ""}
          </span>
        )}
        {c.state === "done" && (
          <span className="text-emerald-300">
            {c.replace ? "original replaced" : `saved as ${base}`}{c.outputSize ? ` · ${fmtBytes(c.outputSize)}` : ""}
          </span>
        )}
        {active && (
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => act(() => api(`/api/admin/downloads/${d.id}/compress`, { method: "DELETE" }))}>
            Cancel
          </Button>
        )}
      </div>
      {c.state === "running" && <ProgressBar value={pct} />}
      {c.state === "failed" && c.error ? <ErrorNote msg={c.error} /> : null}
      {c.state === "cancelled" && <p className="text-muted">Compression was cancelled. The original file is unchanged.</p>}
    </div>
  );
}

function CompressDialog({ d, open, onClose, act }: { d: D; open: boolean; onClose: () => void; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [preset, setPreset] = useState<"480p" | "720p" | "1080p">("720p");
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (open) {
      setPreset("720p");
      setReplace(false);
      setErr("");
    }
  }, [open]);

  const start = async () => {
    setBusy(true);
    setErr("");
    try {
      await api(`/api/admin/downloads/${d.id}/compress`, { method: "POST", body: { preset, replace } });
      onClose();
      await act(() => Promise.resolve());
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <Modal open={open} onClose={onClose} title={`Compress ${d.name}`}>
      <div className="space-y-4">
        <p className="text-sm text-muted">
          Re-encode a smaller MKV with FFmpeg. The video is scaled to the preset height and the audio is AAC 192k. The source is never upscaled.
        </p>
        <div>
          <p className="mb-1.5 text-sm font-medium text-white/80">Preset</p>
          <div className="grid grid-cols-3 gap-2">
            {(["480p", "720p", "1080p"] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPreset(p)}
                className={`rounded-lg border px-3 py-2 text-sm font-semibold transition ${preset === p ? "border-accent bg-accent/25 text-white" : "border-line bg-white/5 text-white/70 hover:bg-white/10"}`}
              >
                {p}
              </button>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted">Default: 720p.</p>
        </div>
        <label className="flex items-start gap-2 rounded-lg border border-line bg-black/20 p-3 text-sm">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} className="mt-0.5" />
          <span>
            <span className="font-medium">Replace the original file</span>
            <span className="mt-0.5 block text-xs text-muted">
              {replace
                ? "The original is replaced only after the compressed file passes ffprobe. This cannot be undone."
                : "Off by default: the original stays and the compressed copy is saved next to it."}
            </span>
          </span>
        </label>
        <ErrorNote msg={err} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={start} loading={busy}>Start compression</Button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * The calibrate action of one host row: it opens that row's own page in the browser now, whatever the row is doing (done,
 * failed, waiting), and shows it so the owner can tap a spot at any time. One live page at a time, as before.
 */
function RowCalibrate({ id, hostId }: { id: string; hostId: string | null }) {
  const [live, setLive] = useState<CalibrationView | null>(null);
  const [err, setErr] = useState("");
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);

  const read = async () => {
    const r = await fetch("/api/admin/calibrations", { cache: "no-store" });
    const j = (await r.json()) as { calibration?: CalibrationView };
    if (j.calibration) setLive(j.calibration);
  };

  // Keep the frame of this row's live page coming while it runs.
  useEffect(() => {
    if (!live?.active || live.downloadId !== id) return;
    const t = setInterval(() => void read().catch(() => {}), 1500);
    return () => clearInterval(t);
  }, [live?.active, live?.downloadId, id]);

  const start = async () => {
    setErr("");
    setStarting(true);
    try {
      const r = await api<{ calibration: CalibrationView }>("/api/admin/calibrations", {
        method: "POST",
        body: { downloadId: id, host: hostId ?? undefined, purpose: "challenge" },
      });
      setLive(r.calibration);
    } catch (e) {
      setErr((e as Error).message);
    }
    setStarting(false);
  };

  const send = async (point: { x: number; y: number; width: number; height: number }) => {
    setErr("");
    setSending(true);
    try {
      const r = await api<{ calibration: CalibrationView }>("/api/admin/calibrations", { method: "PUT", body: point });
      setLive(r.calibration);
    } catch (e) {
      setErr((e as Error).message);
    }
    setSending(false);
  };

  const stop = async () => {
    setErr("");
    try {
      const r = await api<{ calibration: CalibrationView }>("/api/admin/calibrations?stop=1", { method: "DELETE" });
      setLive(r.calibration);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  // Only this row's own live page is shown in this row: another row's page sits in its own card.
  const mine = live && live.downloadId === id ? live : null;
  return (
    <>
      <CalibrateButton onClick={start} loading={starting} title="Open this row's page now and save a click on it" />
      {mine ? (
        <div className="w-full space-y-2">
          <LivePage view={mine} sending={sending} onSend={send} onStop={stop} />
          {err ? <ErrorNote msg={err} /> : null}
        </div>
      ) : err ? (
        <p role="alert" className="w-full text-xs text-red-300">{err}</p>
      ) : null}
    </>
  );
}

/**
 * The page as the browser shows it while it works out the stream (a host row only, while the row is active). The server
 * keeps one small JPEG per job in the temp folder and deletes it with the job, so this costs a request and no storage.
 */
function LiveFrame({ id, active }: { id: string; active: boolean }) {
  const { data } = usePoll<{ frame: { data: string; url: string; at: number } | null }>(
    active ? `/api/admin/downloads/${id}/frame` : null,
    1500,
  );
  const frame = active ? data?.frame ?? null : null;
  if (!frame) return null;
  return (
    <div className="space-y-1">
      <p className="flex min-w-0 items-center gap-2 text-xs text-muted">
        <Badge tone="accent">live</Badge>
        <span className="truncate" title={frame.url}>{frame.url}</span>
      </p>
      <img
        alt="The host page in the browser"
        src={`data:image/jpeg;base64,${frame.data}`}
        className="max-h-80 w-full rounded-lg border border-line bg-black object-contain"
      />
    </div>
  );
}

/**
 * The "solve by hand" panel: the live frame at full width, one tap to place the click, one button to send it. It works on a
 * phone: no hover, no drag, one column. The waiting row lives on the server, so a reload brings this panel back.
 */
function HandoffPanel({ d, handoff, act }: { d: D; handoff: Handoff; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [point, setPoint] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const tap = (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const { x, y } = framePoint(e.clientX, e.clientY, rect);
    setPoint({ x, y, width: Math.round(rect.width), height: Math.round(rect.height) });
  };

  const send = async () => {
    if (!point) return;
    setBusy(true);
    try {
      await act(() => api("/api/admin/downloads/handoff", { method: "POST", body: { id: d.id, ...point } }));
      setPoint(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-amber-400/40 bg-black/40 p-3">
      <p className="text-sm font-semibold">Rift needs one click</p>
      <p className="break-words text-xs text-muted">
        {handoff.host} · {handoff.pageUrl}
      </p>
      <p className="text-xs text-amber-200">{handoff.secondsLeft} s left · {handoff.note}</p>
      {handoff.frame ? (
        <div className="relative w-full overflow-hidden rounded-lg border border-line bg-black">
          <img
            alt="Live host page"
            src={`data:image/jpeg;base64,${handoff.frame.data}`}
            onClick={tap}
            className="block w-full touch-manipulation select-none"
          />
          {point && (
            <span
              aria-hidden
              style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }}
              className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-300 bg-amber-300/30"
            />
          )}
        </div>
      ) : (
        <p className="text-xs text-muted">The frame is coming…</p>
      )}
      <Button className="w-full" onClick={send} loading={busy} disabled={!point}>
        {point ? "Send this click" : "Tap the frame where the video should start"}
      </Button>
      <p className="text-xs text-muted">
        Tap the tick box of the challenge, or the element that starts the video, then send the click. Rift checks the page
        and carries on. A click that does not work can be tried again while time is left.
      </p>
    </div>
  );
}

function AddTorrent({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: () => void }) {
  const [magnet, setMagnet] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const body = () => {
    if (file) { const f = new FormData(); f.set("file", file); return { body: f } as const; }
    return { body: JSON.stringify({ magnet: magnet.trim() }), headers: { "content-type": "application/json" } } as const;
  };
  const reset = () => { setPreview(null); setMagnet(""); setFile(null); setErr(""); setSel(new Set()); };

  async function load() {
    setBusy(true); setErr("");
    try {
      const r = await fetch("/api/admin/downloads/preview", { method: "POST", ...body() });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      setPreview(j.preview); setSel(defaultSelection(j.preview.files));
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  async function add() {
    if (!preview) return;
    setBusy(true); setErr("");
    try {
      let r: Response;
      if (file) { const f = new FormData(); f.set("file", file); f.set("selectedFiles", JSON.stringify([...sel])); r = await fetch("/api/admin/downloads", { method: "POST", body: f }); }
      else r = await fetch("/api/admin/downloads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ magnet: magnet.trim(), selectedFiles: [...sel] }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      reset(); onAdded();
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }

  return (
    <Modal open={open} onClose={() => { reset(); onClose(); }} title="Add torrent" wide>
      {!preview ? (
        <div className="space-y-4">
          <Input label="Magnet link" value={magnet} onChange={(e) => { setMagnet(e.target.value); setFile(null); }} placeholder="magnet:?xt=urn:btih:…" />
          <div className="flex items-center gap-3 text-xs text-muted"><span className="h-px flex-1 bg-line" /> or <span className="h-px flex-1 bg-line" /></div>
          <input ref={fileInput} type="file" accept=".torrent,application/x-bittorrent" hidden onChange={(e) => { setFile(e.target.files?.[0] ?? null); setMagnet(""); }} />
          <button type="button" onClick={() => fileInput.current?.click()} className="flex w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-line px-4 py-6 text-sm text-muted transition hover:border-accent hover:text-white">
            {file ? <><FileDown className="size-5 text-accent" /> {file.name}</> : <><Upload className="size-5" /> Choose a .torrent file</>}
          </button>
          <ErrorNote msg={err} />
          <Button onClick={load} loading={busy} disabled={!magnet.trim() && !file} className="w-full"><Link2 className="size-4" /> Fetch file list</Button>
          <p className="text-xs text-muted">Metadata is fetched from peers (up to ~45 s) before anything is downloaded.</p>
        </div>
      ) : (
        <div className="space-y-4">
          <div><p className="font-semibold">{preview.name}</p><p className="text-xs text-muted">{fmtBytes(preview.totalSize)} · {preview.files.length} files</p></div>
          <FileSelector files={preview.files} selected={sel} onChange={setSel} />
          <ErrorNote msg={err} />
          <div className="flex justify-between"><Button variant="ghost" onClick={() => setPreview(null)}>Back</Button><Button onClick={add} loading={busy} disabled={!sel.size}>Start download</Button></div>
        </div>
      )}
    </Modal>
  );
}
