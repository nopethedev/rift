/**
 * The self check block on /admin/test: the environment the container reports, and one line per check.
 *
 * Presentational only: no hooks and no fetching, so the page can poll and simply hand over the newest view, and a test can
 * render it with `react-dom/server` and read the text.
 */
import { Badge } from "@/components/ui";
import type { SelfCheckEnv, SelfCheckPath, SelfCheckResult, SelfCheckView } from "@/server/webdl/selfcheck";

/** How each browser path is named in the results. */
export const PATH_LABEL: Record<SelfCheckPath, string> = { headless: "headless", headed: "headed (Xvfb)" };

/** The environment rows, in the order the owner reads them when he reports a problem. */
export function envRows(env: SelfCheckEnv | null): Array<{ label: string; value: string }> {
  if (!env) return [];
  return [
    { label: "WEB_DL_HEADLESS", value: env.headless },
    { label: "display", value: env.display ?? "not set" },
    { label: "browser", value: env.browser },
    { label: "ffmpeg", value: env.ffmpeg },
    ...(env.box ? [{ label: "container", value: env.box }] : []),
    { label: "nopecha", value: env.nopecha },
    { label: "solver", value: env.solver },
    { label: "commit", value: env.commit },
    { label: "image", value: env.image },
    { label: "node", value: env.node },
  ];
}

export const resultTone = (r: SelfCheckResult) => (r.ok ? "green" : "red") as "green" | "red";

export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The state badge for the whole run. */
export function selfCheckTone(view: SelfCheckView | null): { tone: "default" | "accent" | "green" | "red"; label: string } {
  if (!view) return { tone: "default", label: "not run" };
  if (view.running) return { tone: "accent", label: "running" };
  if (view.error) return { tone: "red", label: "failed" };
  const failed = view.results.filter((r) => !r.ok).length;
  return failed ? { tone: "red", label: "failed" } : { tone: "green", label: "passed" };
}

export function SelfCheckBody({ view }: { view: SelfCheckView | null }) {
  if (!view) {
    return (
      <p className="text-sm text-muted">
        The check runs the repo&apos;s own fixture host in a real browser, so it works on a server where the real hosts are
        blocked. Press <span className="text-violet-300">Run self check</span> to see the five checks on the browser path
        this container uses.
      </p>
    );
  }
  const failed = view.results.filter((r) => !r.ok).length;
  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-line">
        <p className="border-b border-line px-3 py-2 text-sm font-medium">Environment</p>
        <dl className="grid gap-x-4 gap-y-1 px-3 py-2 text-xs sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)]">
          {envRows(view.env).map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-muted">{row.label}</dt>
              <dd className="break-words font-mono">{row.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="divide-y divide-line rounded-lg border border-line">
        {view.results.length === 0 ? (
          <p className="px-3 py-2 text-xs text-muted">
            {view.running ? "First check is starting (the browser takes a few seconds)…" : "No results."}
          </p>
        ) : (
          view.results.map((r) => (
            <div key={`${r.id}-${r.path}-${r.ms}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 px-3 py-2 text-xs sm:grid-cols-[minmax(0,13rem)_7rem_4rem_4rem_minmax(0,1fr)]">
              <span className="font-medium">{r.name}</span>
              <Badge tone="default" className="justify-self-start">{PATH_LABEL[r.path]}</Badge>
              <Badge tone={resultTone(r)} className="justify-self-start">{r.ok ? "pass" : "fail"}</Badge>
              <span className="tabular-nums text-muted">{seconds(r.ms)}</span>
              <span className="col-span-2 break-words text-muted sm:col-span-1">{r.detail}</span>
            </div>
          ))
        )}
      </div>
      <p className="text-xs text-muted">
        {view.stopped ? <span className="text-red-300">stopped: {view.stopped} · </span> : null}
        {view.error ? <span className="text-red-300">{view.error} · </span> : null}
        {view.summary ?? (view.running ? `running on ${view.path ? PATH_LABEL[view.path] : "the browser"} · cap ${Math.round(view.capMs / 60_000)} minutes` : "")}
        {!view.running && failed > 0 ? " · the reason line of each fail is above" : ""}
      </p>
    </div>
  );
}
