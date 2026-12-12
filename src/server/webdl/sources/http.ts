/**
 * Strategy 2: ask for the source JSON with the browser's own clearance as a plain HTTP request.
 *
 * Cloudflare checks the `cf_clearance` cookie together with the user agent and a plausible set of browser headers. The
 * cookies come straight from the Camoufox context (never typed by a human), and the headers copy what a same-origin XHR
 * from that page sends. This is much cheaper than another browser: one request, no GTK, no challenge.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JsonResponse } from "./types";
import { proxyForSource, sourceFetch } from "./errors";

export interface ClearanceOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Page the request pretends to come from (the API origin root by default). */
  referer?: string;
  /** Log line for every retry and for the final failure (`docker logs`). */
  log?: (line: string) => void;
}

/** Browser-like headers for a same-origin fetch from the source page. */
export function clearanceHeaders(url: string, cookies: string, userAgent: string, referer?: string): Record<string, string> {
  const origin = new URL(url).origin;
  return {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-US,en;q=0.9",
    "cache-control": "no-cache",
    pragma: "no-cache",
    referer: referer ?? `${origin}/`,
    origin,
    cookie: cookies,
    "user-agent": userAgent,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "x-requested-with": "XMLHttpRequest",
  };
}

/**
 * One GET with the exported clearance. No redirect following: a redirect here means a challenge, not a new page.
 * A network failure is retried when it is transient and always reported with its URL, cause and wait, never as the bare
 * "fetch failed" Node prints.
 */
export async function fetchWithClearance(
  url: string,
  cookies: string,
  userAgent: string,
  opts: ClearanceOptions = {},
): Promise<JsonResponse> {
  const { response: res } = await sourceFetch(
    url,
    {
      method: "GET",
      redirect: "manual",
      headers: clearanceHeaders(url, cookies, userAgent, opts.referer),
    },
    { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 20_000, log: opts.log, proxied: !!proxyForSource(url) },
  );
  const body = await res.text();
  return { status: res.status, body, contentType: res.headers.get("content-type") ?? undefined };
}

/**
 * Strategy 4: keep the last answer, so a blocked link step can be looked at later instead of guessed about.
 * Writes `perf/webdl-<timestamp>/l-failure.html` and `l-failure.headers.txt`, returns the directory.
 */
export async function persistSourceFailure(info: {
  url: string;
  status: number;
  body: string;
  contentType?: string;
  log: string[];
  root?: string;
}): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dir = path.join(info.root ?? path.join(process.cwd(), "perf"), `webdl-${stamp}`);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "l-failure.html"), info.body || "(empty body)");
  const headers = [
    `url: ${info.url}`,
    `status: ${info.status}`,
    `content-type: ${info.contentType ?? "unknown"}`,
    `saved: ${new Date().toISOString()}`,
    "",
    "--- log ---",
    ...info.log,
    "",
  ].join("\n");
  await writeFile(path.join(dir, "l-failure.headers.txt"), headers);
  return dir;
}
