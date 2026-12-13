"use client";
import { useCallback, useEffect, useState } from "react";
import { Crosshair, Play, Trash2 } from "lucide-react";
import { Badge, Button, Card, Select, Skeleton, api } from "@/components/ui";
import { ErrorNote, PageHeader, ago } from "../parts";
import { LivePage, purposeWords, type CalibrationView } from "./live-panel";

/** One saved click: where to press on a host page, and what that click is for. */
interface SavedCalibration {
  id: string;
  host: string;
  domain: string;
  pattern: string;
  purpose: "challenge" | "extract";
  x: number;
  y: number;
  width: number;
  height: number;
  uses: number;
  createdAt: string;
  lastUsedAt: string | null;
}

interface HostChoice {
  id: string;
  label: string;
  domains: string[];
}

export default function CalibrationsPage() {
  const [rows, setRows] = useState<SavedCalibration[] | null>(null);
  const [hosts, setHosts] = useState<HostChoice[]>([]);
  const [live, setLive] = useState<CalibrationView | null>(null);
  const [host, setHost] = useState("");
  const [purpose, setPurpose] = useState<"challenge" | "extract">("challenge");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/admin/calibrations", { cache: "no-store" });
      const j = (await r.json()) as {
        calibrations?: SavedCalibration[];
        calibration?: CalibrationView;
        hosts?: HostChoice[];
        error?: string;
      };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setRows(j.calibrations ?? []);
      setHosts(j.hosts ?? []);
      setLive(j.calibration ?? null);
    } catch (e) {
      setErr((e as Error).message);
      setRows([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // While a live page is open, keep its frame coming: the owner watches the page move under his eyes.
  useEffect(() => {
    if (!live?.active) return;
    const t = setInterval(() => void load(), 1500);
    return () => clearInterval(t);
  }, [live?.active, load]);

  const start = async () => {
    setErr("");
    setStarting(true);
    try {
      const r = await api<{ calibration: CalibrationView }>("/api/admin/calibrations", {
        method: "POST",
        body: { host: host || undefined, purpose },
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
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const remove = async (id: string) => {
    setErr("");
    setBusy(id);
    try {
      await api(`/api/admin/calibrations?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  };

  return (
    <>
      <PageHeader
        title="Calibrations"
        subtitle="One saved click per host page, used when a challenge stalls."
        actions={
          <Badge tone={rows && rows.length ? "accent" : "default"}>
            {rows ? `${rows.length} saved` : "loading"}
          </Badge>
        }
      />
      <Card className="mb-4 space-y-3">
        <div>
          <p className="text-sm font-medium">Open a live page</p>
          <p className="mt-1 text-sm text-muted">
            Pick a host and Rift opens its page in the browser now, whether or not a download is running. Tap the spot you
            want Rift to press, then press <span className="text-white">Save this click</span>. The spot is kept for that
            host and page, and every later run of that host uses it when the automatic attempt needs it.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
          <Select label="Host" value={host} onChange={(e) => setHost(e.target.value)}>
            <option value="">{hosts.length ? "Pick the host Rift last used" : "No host known yet"}</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label} · {h.id}
              </option>
            ))}
          </Select>
          <Select label="The click is to" value={purpose} onChange={(e) => setPurpose(e.target.value as "challenge" | "extract")}>
            <option value="challenge">get past the captcha</option>
            <option value="extract">start the video</option>
          </Select>
          <Button onClick={start} loading={starting} disabled={!host || !!live?.active} title="Open the page in the browser">
            <Play className="size-4" /> Open page
          </Button>
        </div>
        <p className="text-xs text-muted">
          Rift opens the page of your newest row for that host, or the page of your newest saved click for it. To open the
          page of one exact row, use <span className="text-white/80">Calibrate</span> in that row on Downloads.
        </p>
        {/* The panel is shown only when a page is really open (or a session just ended): an idle view has no frame. */}
        {live && (live.active || live.outcome || live.frame) ? (
          <LivePage view={live} sending={sending} onSend={send} onStop={stop} />
        ) : null}
      </Card>
      <Card className="mb-4">
        <p className="text-sm font-medium">How this works</p>
        <p className="mt-1 text-sm text-muted">
          When a challenge stalls, the download row gives you a live frame of the page. You tap the spot, you press{" "}
          <span className="text-white">Send this click</span>, and Rift clicks it in the same browser. That spot is saved
          for the host of that page, so the next row of the same host uses it by itself. You can also open a live page here
          at any time, with the card above.
        </p>
      </Card>
      <ErrorNote msg={err} />
      {!rows ? (
        <Skeleton className="mt-3 h-24" />
      ) : rows.length === 0 ? (
        <Card className="mt-3 py-14 text-center text-muted">
          No saved clicks yet. Open a live page above, or wait for a download row to ask for one.
        </Card>
      ) : (
        <div className="mt-3 divide-y divide-line rounded-xl border border-line bg-surface/60">
          {rows.map((c) => (
            <div key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3 text-sm sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_10rem_7rem_6rem_6rem_auto]">
              <span className="flex min-w-0 items-center gap-2 font-medium">
                <Crosshair className="size-4 shrink-0 text-accent" />
                <span className="truncate" title={c.host}>{c.host === "source" ? "source page" : c.host}</span>
                {c.host === "source" ? <Badge tone="amber">source</Badge> : null}
              </span>
              <span className="col-span-2 min-w-0 break-words text-xs text-muted sm:col-span-1" title={c.pattern}>
                <span className="font-mono">{c.pattern}</span>
                <span className="ml-2">({c.x.toFixed(3)}, {c.y.toFixed(3)}) of {c.width}×{c.height}</span>
              </span>
              <span className="justify-self-start" title={c.purpose}>
                <Badge tone={c.purpose === "challenge" ? "amber" : "accent"}>{purposeWords(c.purpose)}</Badge>
              </span>
              <span className="text-xs text-muted">{ago(c.createdAt)}</span>
              <span className="text-xs text-muted">used {c.uses} time{c.uses === 1 ? "" : "s"}</span>
              <Button
                size="sm"
                variant="ghost"
                className="justify-self-end text-red-300"
                title="Delete this saved click"
                loading={busy === c.id}
                onClick={() => remove(c.id)}
              >
                <Trash2 className="size-4" /> delete
              </Button>
            </div>
          ))}
        </div>
      )}
      <p className="mt-4 text-xs text-muted">
        A saved click is only used for its own host and page pattern, and only when the automatic attempt needs it. Delete
        one here and Rift stops using it at once.
      </p>
    </>
  );
}
