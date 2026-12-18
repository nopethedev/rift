/**
 * Web-host candidates for on-demand playback, in the admin source-priority order.
 *
 * VidRift needs no lookup: its embed URL is built from the TMDb id. PrimeSrc uses the stored host page when there is
 * one, else asks the source for its first supported server and follows its link. The candidates are produced lazily, so
 * a working VidRift stream never waits for a PrimeSrc lookup. The on-demand session tries them in order and uses the
 * first one that resolves to a playable stream.
 */
import { mapSourceServers } from "./webdl/hosts";
import { findSource, orderedSources, type SourceProvider, type SourceQuery, type SourceServer } from "./webdl/sources";
import { vidriftEmbedUrl } from "./webdl/sources/vidrift";

export interface WebCandidateDeps {
  query: SourceQuery;
  /** The stored `webdl:<pageUrl>` row for this title, when there is one. */
  storedPage?: string | null;
  /** Provider ids in priority order. Default: the admin source-priority setting. */
  priority?: string[];
  /** Tests inject the source calls. */
  lookup?: (provider: SourceProvider, query: SourceQuery) => Promise<SourceServer[]>;
  link?: (provider: SourceProvider, server: SourceServer, query: SourceQuery) => Promise<string | null>;
  log?: (line: string) => void;
}

/** The VidRift embed page for a title, or null when the query has no usable TMDb id / episode. */
export function vidriftPageFor(query: SourceQuery): string | null {
  try {
    return vidriftEmbedUrl(query);
  } catch {
    return null;
  }
}

function isVidriftPage(url: string): boolean {
  try {
    return /(^|\.)vidrift\.(?:net|in)$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Candidate host pages in priority order, produced one at a time. A consumer that stops after the first working source
 * never triggers the next source's lookup.
 */
export async function* webCandidateStream(deps: WebCandidateDeps): AsyncGenerator<string> {
  const seen = new Set<string>();
  const fresh = (url: string | null | undefined): string | null => {
    const value = (url ?? "").trim();
    if (!value || seen.has(value)) return null;
    seen.add(value);
    return value;
  };
  const stored = (deps.storedPage ?? "").trim();
  const storedIsVidrift = !!stored && isVidriftPage(stored);
  const providers = deps.priority
    ? deps.priority.map((id) => findSource(id)).filter((p): p is SourceProvider => !!p)
    : orderedSources();
  for (const provider of providers) {
    if (provider.id === "vidrift") {
      const url = fresh(vidriftPageFor(deps.query));
      if (url) yield url;
      continue;
    }
    if (provider.id === "primesrc") {
      if (stored && !storedIsVidrift) {
        const url = fresh(stored);
        if (url) yield url;
        continue;
      }
      try {
        const servers = await (deps.lookup ?? ((p, q) => p.lookup(q)))(provider, deps.query);
        const views = mapSourceServers(servers);
        const choice = views.find((v) => v.supported);
        if (!choice) continue;
        const server = servers.find((s) => s.key === choice.key) ?? { name: choice.name, key: choice.key };
        const linked = deps.link
          ? await deps.link(provider, server, deps.query)
          : (
              await provider.link(choice.key, {
                gosUrl: choice.gosUrl,
                token: choice.token,
                query: deps.query,
                serverName: choice.name,
              })
            ).link;
        const url = fresh(linked);
        if (url) yield url;
      } catch (e) {
        deps.log?.(
          `[ondemand] source ${provider.id} candidate failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      continue;
    }
    if (stored && !storedIsVidrift) {
      const url = fresh(stored);
      if (url) yield url;
    }
  }
  if (stored && !storedIsVidrift) {
    const url = fresh(stored);
    if (url) yield url;
  }
}

/** The full candidate list, in order. */
export async function webCandidates(deps: WebCandidateDeps): Promise<string[]> {
  const out: string[] = [];
  for await (const url of webCandidateStream(deps)) out.push(url);
  return out;
}
