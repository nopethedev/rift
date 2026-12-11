/**
 * Which source an on-demand stream plays from (Settings → On-demand streaming → Stream source).
 *
 *   torrent  peer-to-peer streaming only: today's behaviour, unchanged.
 *   web      never start a torrent: resolve the stored video-host page and proxy that stream.
 *   both     torrent first; when the torrent path cannot start, fall back to the stored web host page.
 *
 * A finished library file that exists on disk is served directly, whatever the setting says. This module holds the rule
 * and the order, with every side effect injected, so the three settings and the fallback are tested without a torrent
 * client, a browser or a database.
 */

export type StreamSource = "torrent" | "web" | "both";

export const STREAM_SOURCES: readonly StreamSource[] = ["torrent", "web", "both"] as const;

export const DEFAULT_STREAM_SOURCE: StreamSource = "both";

export const isStreamSource = (v: unknown): v is StreamSource =>
  typeof v === "string" && (STREAM_SOURCES as readonly string[]).includes(v);

export interface SourcePlan {
  tryTorrent: boolean;
  tryWeb: boolean;
}

/** What the setting allows, in order. */
export function planOnDemand(source: StreamSource): SourcePlan {
  switch (source) {
    case "torrent":
      return { tryTorrent: true, tryWeb: false };
    case "web":
      return { tryTorrent: false, tryWeb: true };
    default:
      return { tryTorrent: true, tryWeb: true };
  }
}

export interface NoWebSourceError extends Error {
  status: 404;
  code: "no-web-source";
}

export const noWebSource = (): NoWebSourceError =>
  Object.assign(new Error("No web host source for this item."), { status: 404 as const, code: "no-web-source" as const });

export interface OnDemandDeps {
  /** A library file for this item that exists on disk, if there is one. */
  localFile: () => Promise<{ fileId: string } | null>;
  /** The stored web-host page URL for this item (`Download.magnet = "webdl:<pageUrl>"`), if there is one. */
  webPage: () => Promise<string | null>;
  startTorrent: () => Promise<unknown>;
  /** Resolve the page and open a proxy session; returns the session id. */
  startWeb: (pageUrl: string) => Promise<{ id: string }>;
  log: (line: string) => void;
}

export type OnDemandResult =
  | { local: { fileId: string } }
  | { stream: unknown }
  | { web: { id: string } };

/**
 * The on-demand order: local file, then torrent and/or web host as the setting says. The error of the path that was
 * supposed to work is the one that reaches the player; a web start failure keeps its own message when the web host was
 * the only choice.
 */
export async function startOnDemand(input: { source: StreamSource; deps: OnDemandDeps }): Promise<OnDemandResult> {
  const { source, deps } = input;
  const plan = planOnDemand(source);

  const local = await deps.localFile();
  if (local) return { local: { fileId: local.fileId } };

  const webPage = plan.tryWeb ? await deps.webPage() : null;

  if (plan.tryTorrent) {
    try {
      const stream = await deps.startTorrent();
      return { stream };
    } catch (e) {
      if (!plan.tryWeb) throw e;
      const reason = e instanceof Error ? e.message : String(e);
      if (!webPage) {
        deps.log(`[ondemand] torrent failed (${reason}) and there is no web host source: nothing else to try`);
        throw e;
      }
      deps.log(`[ondemand] torrent failed (${reason}): falling back to the web host ${webPage}`);
    }
  }

  if (!plan.tryWeb) throw new Error("On-demand streaming has no usable source.");
  if (!webPage) throw noWebSource();
  const web = await deps.startWeb(webPage);
  return { web: { id: web.id } };
}
