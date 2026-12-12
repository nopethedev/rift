"use client";
import { useRef, useState } from "react";
import { ChevronDown, FileDown, Link2, Pause, Play, Plus, RefreshCw, Square, Trash2, Upload } from "lucide-react";
import { usePoll } from "@/lib/use-poll";
import { fmtBytes, tmdbImg } from "@/lib/types";
import { Badge, Button, Card, Input, Skeleton, api } from "@/components/ui";
import { ErrorNote, Modal, PageHeader } from "../parts";
import { FileSelector, type Preview, defaultSelection, fmtEta, fmtSpeed } from "../torrent-parts";

interface D {
  id: string; infoHash: string; name: string; status: string; progress: number; size: number; downloaded: number; downloadSpeed: number; uploadSpeed: number;
  peers: number; ratio: number; eta: number | null; error?: string | null; note?: string | null; savePath: string; mediaType?: string | null; tmdbId?: number | null;
  files: { index: number; path: string; size: number; selected: boolean; progress: number }[]; art?: string | null;
  /** A video-host download (webdl): no peers, no ratio, its own speed. */
  host?: boolean;
}

const TONE: Record<string, "green" | "accent" | "amber" | "red" | "default"> = { downloading: "accent", completed: "green", imported: "green", seeding: "green", paused: "amber", error: "red", metadata: "amber", queued: "default", importing: "accent", interrupted: "amber" };

export default function DownloadsPage() {
  const { data, loading, reload } = usePoll<{ downloads: D[] }>("/api/admin/downloads", 2000);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState("");
  const act = async (fn: () => Promise<unknown>) => { setErr(""); try { await fn(); await reload(); } catch (e) { setErr((e as Error).message); } };

  const totals = data?.downloads.reduce((a, d) => ({ down: a.down + d.downloadSpeed, up: a.up + d.uploadSpeed }), { down: 0, up: 0 });
  return (
    <>
      <PageHeader title="Downloads" subtitle={totals ? `↓ ${fmtSpeed(totals.down)}  ↑ ${fmtSpeed(totals.up)}` : "WebTorrent download manager"} actions={<Button onClick={() => setAdding(true)}><Plus className="size-4" /> Add torrent</Button>} />
      <p className="-mt-3 mb-5 text-xs text-muted">Only add content you own or are licensed to download. Nothing is ever downloaded automatically.</p>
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
  const [sel, setSel] = useState<Set<number> | null>(null);
  const active = ["downloading", "metadata", "queued"].includes(d.status);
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
        <div className="flex gap-1">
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
    </Card>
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
