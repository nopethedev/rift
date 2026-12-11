/**
 * Live-domain step for hosts whose mirrors rotate (DoodStream today).
 *
 * Some hosts change their working domain every few months: the old one answers 301, then 403, then nothing. The adapter
 * cannot know the code's live host from the URL, so it asks a short list of known domains, keeps the first one that
 * answers, and remembers it for the rest of the process (a module-level map, like the other webdl caches).
 *
 * Pure data in, fetch injectable: the tests run this without a network.
 */

export const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0";

/** Short on purpose: a dead mirror must not hold the whole resolve. */
export const DOMAIN_TIMEOUT_MS = 3500;

export interface DomainHit {
  origin: string;
  /** URL after redirects (some mirrors redirect to a player domain). */
  pageUrl: string;
  status: number;
}

export interface ProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** One human-readable line per attempt, in order. */
  notes?: string[];
}

const remembered = new Map<string, string>();

/** The domain that answered last time, for this host id. */
export const rememberedDomain = (hostId: string): string | undefined => remembered.get(hostId);
export const rememberDomain = (hostId: string, origin: string): void => void remembered.set(hostId, origin);
/** Tests only: drop the per-process memory. */
export const forgetDomains = (): void => void remembered.clear();

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

const shortError = (e: unknown): string => {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as Error & { cause?: { code?: string } }).cause;
  if (e.name === "TimeoutError" || e.name === "AbortError") return "no answer in time";
  if (cause?.code) return cause.code;
  return e.message.split("\n")[0].slice(0, 80);
};

/**
 * Try each origin, in order, and return the first one that serves the page.
 * A 404/410 means "the domain works, the file is gone": that ends the search, it is not a dead mirror.
 */
export async function probeDomains(
  hostId: string,
  origins: string[],
  pathOf: (origin: string) => string,
  opts: ProbeOptions = {},
): Promise<DomainHit | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DOMAIN_TIMEOUT_MS;
  const notes = opts.notes;

  for (const origin of origins) {
    const url = new URL(pathOf(origin), origin).toString();
    const started = Date.now();
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const ms = Date.now() - started;
      const finalUrl = res.url || url;
      if (res.status === 404 || res.status === 410) {
        notes?.push(`${hostOf(origin)}: HTTP ${res.status} (the domain answers, the video does not exist)`);
        return { origin, pageUrl: finalUrl, status: res.status };
      }
      if (res.status >= 400) {
        notes?.push(`${hostOf(origin)}: HTTP ${res.status} (${ms} ms), next domain`);
        continue;
      }
      const redirected = hostOf(finalUrl) !== hostOf(origin) ? ` → ${hostOf(finalUrl)}` : "";
      notes?.push(`${hostOf(origin)}: HTTP ${res.status}${redirected} (${ms} ms)`);
      rememberDomain(hostId, origin);
      return { origin, pageUrl: finalUrl, status: res.status };
    } catch (e) {
      notes?.push(`${hostOf(origin)}: ${shortError(e)}`);
    }
  }
  return null;
}

/** Origin list: the input's own origin, then the mirror that answered before, then the known domains, each once. */
export function candidateOrigins(hostId: string, input: URL, domains: string[]): string[] {
  const out: string[] = [];
  const add = (o: string) => {
    const origin = o.replace(/\/+$/, "");
    if (!out.includes(origin)) out.push(origin);
  };
  add(input.origin);
  const rememberedOrigin = rememberedDomain(hostId);
  if (rememberedOrigin) add(rememberedOrigin);
  for (const d of domains) add(`https://${d}`);
  return out;
}
