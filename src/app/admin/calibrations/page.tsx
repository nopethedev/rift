"use client";
import { useCallback, useEffect, useState } from "react";
import { Crosshair, Trash2 } from "lucide-react";
import { Badge, Button, Card, Skeleton, api } from "@/components/ui";
import { ErrorNote, PageHeader, ago } from "../parts";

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

export default function CalibrationsPage() {
  const [rows, setRows] = useState<SavedCalibration[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/admin/calibrations", { cache: "no-store" });
      const j = (await r.json()) as { calibrations?: SavedCalibration[]; error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setRows(j.calibrations ?? []);
    } catch (e) {
      setErr((e as Error).message);
      setRows([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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
      <Card className="mb-4">
        <p className="text-sm font-medium">How this works</p>
        <p className="mt-1 text-sm text-muted">
          When a challenge stalls, the download row gives you a live frame of the page. You tap the spot, you press{" "}
          <span className="text-white">Send this click</span>, and Rift clicks it in the same browser. That spot is saved
          for the host of that page, so the next row of the same host uses it by itself.
        </p>
      </Card>
      <ErrorNote msg={err} />
      {!rows ? (
        <Skeleton className="mt-3 h-24" />
      ) : rows.length === 0 ? (
        <Card className="mt-3 py-14 text-center text-muted">
          No saved clicks yet. When a host page needs one, the download row asks for it.
        </Card>
      ) : (
        <div className="mt-3 divide-y divide-line rounded-xl border border-line bg-surface/60">
          {rows.map((c) => (
            <div key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3 text-sm sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_7rem_6rem_6rem_auto]">
              <span className="flex min-w-0 items-center gap-2 font-medium">
                <Crosshair className="size-4 shrink-0 text-accent" />
                <span className="truncate" title={c.host}>{c.host}</span>
              </span>
              <span className="col-span-2 min-w-0 break-words text-xs text-muted sm:col-span-1" title={c.pattern}>
                <span className="font-mono">{c.pattern}</span>
                <span className="ml-2">({c.x.toFixed(3)}, {c.y.toFixed(3)}) of {c.width}×{c.height}</span>
              </span>
              <Badge tone={c.purpose === "challenge" ? "amber" : "accent"} className="justify-self-start">{c.purpose}</Badge>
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
