import "server-only";
/**
 * The Turnstile token path: the EzSolver service the video-host container runs.
 *
 * Rift no longer clicks Cloudflare's tick box itself. `scripts/ezsolver/service.py` (EzSolver, MIT, a real Chrome through
 * `nodriver`) runs inside the same container, and the Python sidecar asks it for one token with the page's own sitekey:
 *
 *   GET  /health  → {"status":"ok","active":0,"queued":0}
 *   POST /solve   → {"token":"0.…","elapsed":1.8}   or   HTTP 500 {"error":"…"}
 *
 * This module is the app's read-only side of that service: one line for `/admin/test`, so the owner can see whether the
 * token path is available before a row fails on it. It never throws: a service that is down is a sentence, not an error.
 */
import { webdlConfig } from "./config";

/** The service's own default port (`scripts/ezsolver/service.py`). */
const DEFAULT_PORT = 8191;

/** The port the service listens on (`EZ_SOLVER_PORT`, clamped to a real port). */
export function solverPort(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.EZ_SOLVER_PORT ?? "").trim();
  const port = Number(raw || DEFAULT_PORT);
  return Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.floor(port) : DEFAULT_PORT;
}

/**
 * Where the service is. `EZ_SOLVER_URL` wins (a service on another box), else loopback on `EZ_SOLVER_PORT`: the sidecar
 * and the service share one container, so loopback is the normal case.
 */
export function solverUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = (env.EZ_SOLVER_URL ?? "").trim();
  if (raw) return raw.replace(/\/+$/, "");
  return `http://127.0.0.1:${solverPort(env)}`;
}

/** Is the token path turned off on purpose? Only the exact value `off` does it. */
export function solverOff(env: Record<string, string | undefined> = process.env): boolean {
  return (env.WEB_DL_SOLVER ?? "").trim().toLowerCase() === "off";
}

/** How long a health check may take (`EZ_SOLVER_HEALTH_S`, default 2 s, clamped to 1..10). */
export function solverTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number((env.EZ_SOLVER_HEALTH_S ?? "").trim() || 2);
  if (!Number.isFinite(raw) || raw <= 0) return 2000;
  return Math.min(10_000, Math.max(1000, Math.round(raw * 1000)));
}

/**
 * What the health check found. `kind` decides how the line reads:
 * - `off` — turned off with `WEB_DL_SOLVER=off`;
 * - `ok` — the service answered `{"status":"ok", …}`;
 * - `down` — nothing answered, the request timed out, or the body was not the service's JSON;
 * - `error` — the service answered, with a status other than 200.
 */
export interface SolverHealth {
  ok: boolean;
  kind: "ok" | "off" | "down" | "error";
  /** One plain sentence, without the `solver:` prefix. */
  detail: string;
  status?: string;
  active?: number;
  queued?: number;
}

/** The sentence for a failed request: a timeout says how long it waited, so a hanging service is readable. */
function failureSentence(error: unknown, url: string, timeoutMs: number): string {
  const name = (error as { name?: unknown } | null)?.name;
  const message = (error as { message?: unknown } | null)?.message;
  // `fetch` wraps the real reason: a refused connection is `cause.code = ECONNREFUSED` under "fetch failed".
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = typeof cause?.code === "string" ? cause.code : "";
  const causeMessage = typeof cause?.message === "string" ? cause.message : "";
  const text = typeof message === "string" ? message : String(error ?? "unknown error");
  const all = `${code} ${causeMessage} ${text}`;
  if (name === "TimeoutError" || name === "AbortError" || /time[ds]?\s*out/i.test(all)) {
    // 0.3 s for a test's short wait, 2 s for the setting: the number is what the request really waited.
    const seconds = Math.round(Math.max(0.1, timeoutMs / 1000) * 10) / 10;
    return `the request timed out after ${seconds} s`;
  }
  if (/ECONNREFUSED/i.test(all)) return `nothing is listening at ${url} (connection refused)`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(all)) return `the host name in ${url} could not be resolved`;
  if (/ECONNRESET|socket hang up/i.test(all)) return `the connection to ${url} was closed before it answered`;
  return (causeMessage || text).trim() || `the request to ${url} failed`;
}

/**
 * Ask the service how it is. Never throws: a service that is down, a body that is not JSON, a 500 and a timeout each come
 * back as `{ ok: false, detail }`. The timeout is a hard abort, so a dead service cannot hold the admin page.
 */
export async function solverHealth(
  opts: { url?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<SolverHealth> {
  if (solverOff()) return { ok: false, kind: "off", detail: "turned off (WEB_DL_SOLVER=off)" };
  const url = opts.url ?? solverUrl();
  const timeoutMs = opts.timeoutMs ?? solverTimeoutMs();
  const doFetch = opts.fetchImpl ?? fetch;
  let answer: Response;
  try {
    answer = await doFetch(`${url}/health`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (error) {
    return { ok: false, kind: "down", detail: failureSentence(error, url, timeoutMs) };
  }
  let body = "";
  try {
    body = await answer.text();
  } catch {
    body = "";
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(body) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  if (!answer.ok) {
    const why = parsed && typeof parsed.error === "string" ? parsed.error.trim() : "";
    return {
      ok: false,
      kind: "error",
      detail: `the service answered HTTP ${answer.status}${why ? `: ${why}` : ""}`,
    };
  }
  if (!parsed) return { ok: false, kind: "down", detail: "the answer from the service was not JSON" };
  const status = typeof parsed.status === "string" ? parsed.status : "";
  const active = typeof parsed.active === "number" ? parsed.active : undefined;
  const queued = typeof parsed.queued === "number" ? parsed.queued : undefined;
  if (status !== "ok") {
    return {
      ok: false,
      kind: "error",
      detail: `the service says its status is ${status ? `"${status}"` : "unknown"}`,
      ...(status ? { status } : {}),
    };
  }
  const counts: string[] = [];
  if (active !== undefined) counts.push(`${active} solving`);
  if (queued !== undefined) counts.push(`${queued} queued`);
  return {
    ok: true,
    kind: "ok",
    detail: `healthy${counts.length ? ` (${counts.join(", ")})` : ""}`,
    status,
    ...(active !== undefined ? { active } : {}),
    ...(queued !== undefined ? { queued } : {}),
  };
}

/**
 * The one line `/admin/test` shows for the token path:
 *
 *   solver: healthy (0 solving, 0 queued) at http://127.0.0.1:8191
 *   solver: not answering at http://127.0.0.1:8191 (the request timed out after 2 s)
 *   solver: the service answered HTTP 500: Cloudflare Turnstile error 110200: …
 *   solver: turned off (WEB_DL_SOLVER=off)
 */
export function solverLine(health: SolverHealth, url: string = solverUrl()): string {
  if (health.kind === "off") return `solver: ${health.detail}`;
  if (health.kind === "ok") return `solver: ${health.detail} at ${url}`;
  if (health.kind === "error") return `solver: ${health.detail}`;
  return `solver: not answering at ${url} (${health.detail})`;
}

/** The line for a caller that only wants the state, with the admin settings respected (none of them cover the solver). */
export async function solverReport(): Promise<{ health: SolverHealth; line: string }> {
  // The config is read so a caller that has just saved settings does not need a second import; the solver has no setting
  // of its own yet, and this keeps the module's shape the same as the other webdl modules.
  void webdlConfig();
  const health = await solverHealth();
  return { health, line: solverLine(health) };
}
