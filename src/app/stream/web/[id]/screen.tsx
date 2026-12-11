"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Loader2, Zap } from "lucide-react";
import { Button, api } from "@/components/ui";
import { Player } from "@/components/player/player";

interface S {
  id: string;
  pageUrl: string;
  status: "resolving" | "ready" | "error";
  error?: string | null;
  name: string;
  fileName: string | null;
  fileSize: number;
  host: string | null;
  meta: { title: string; subtitle?: string; backPath?: string } | null;
}

/** Waiting screen for a web host stream: the page is resolved in the background, then the player takes over. */
export function WebStreamScreen({ id }: { id: string }) {
  const router = useRouter();
  const [s, setS] = useState<S | null>(null);
  const [err, setErr] = useState("");
  const ready = useRef(false);

  useEffect(() => {
    let live = true;
    const tick = async () => {
      try {
        const r = await api<{ stream: S }>(`/api/ondemand/web/${id}`);
        if (!live) return;
        setS(r.stream);
        if (r.stream.status === "ready") ready.current = true;
      } catch (e) {
        if (live) setErr((e as Error).message);
      }
    };
    tick();
    const t = setInterval(() => { if (!ready.current) tick(); }, 1500);
    return () => { live = false; clearInterval(t); };
  }, [id]);

  if (s?.status === "ready") return <Player web fileId={id} />;

  const home = s?.meta?.backPath ?? "/";
  const stop = async () => {
    await api(`/api/ondemand/web/${id}`, { method: "DELETE" }).catch(() => {});
    router.push(home);
  };
  const failed = err || (s?.status === "error" ? s.error : "");

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 text-center">
      <Link href={home} className="absolute left-5 top-5 flex items-center gap-2 text-sm text-muted hover:text-white"><ArrowLeft className="size-4" /> Back</Link>
      {failed ? (
        <>
          <AlertTriangle className="size-12 text-amber-400" />
          <p className="max-w-md text-lg">{failed}</p>
          <Button variant="secondary" onClick={stop}>Go back</Button>
        </>
      ) : (
        <>
          <span className="btn-primary flex size-20 items-center justify-center rounded-2xl"><Zap className="size-10 animate-pulse" /></span>
          <div>
            <h1 className="text-2xl font-bold">Opening the web host…</h1>
            <p className="mx-auto mt-1 max-w-md truncate text-sm text-muted">{s?.meta ? `${s.meta.title}${s.meta.subtitle ? ` · ${s.meta.subtitle}` : ""}` : s?.name ?? "Resolving the page"}</p>
          </div>
          <Loader2 className="size-6 animate-spin text-muted" />
          <p className="max-w-sm text-xs text-muted">The page is opened in a private browser and the stream is played through Rift. Nothing is added to your library.</p>
          <Button variant="ghost" className="text-red-300" onClick={stop}>Cancel</Button>
        </>
      )}
    </main>
  );
}
