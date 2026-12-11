/**
 * The admin "Test mode" run: ask the real source for Harry Potter (or whatever id is given), pick the first server a host
 * adapter handles, open that host page in Camoufox while streaming frames to the admin, capture the real media URL, probe
 * it with a ranged request, and show the headers needed to replay it.
 *
 * One run at a time, admin only, 3 minute hard limit, and every step has its own state and a plain reason when it fails.
 * Frames live in memory only and are dropped when the run ends (the last one stays on screen).
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { HttpError } from "@/server/api";
import { adapterForSourceName, findAdapter, mapSourceServers } from "./hosts";
import { capturePage, type CaptureResult } from "./engine";
import { primesrcProvider } from "./sources/primesrc";
import type { SourceServer } from "./sources/types";
import { WebdlError, type HostAdapter, type ResolvedStream } from "./types";
import {
  defaultStore,
  fmtAge,
  getEntry,
  keys,
  putEntry,
  redactedForLog,
  ttlFor,
  type CacheStore,
  type CachedLink,
} from "./cache";

export type StepState = "pending" | "running" | "pass" | "fail";

export interface StepView {
  id: string;
  title: string;
  state: StepState;
  /** One line: what happened, in plain words. */
  detail: string;
  /** `hit` / `miss` for a cached lookup, null when the step is not cached. */
  cache: "hit" | "miss" | null;
}

export interface Frame {
  seq: number;
  /** Page URL at capture time. */
  url: string;
  /** base64 JPEG, no data: prefix. */
  data: string;
}

export interface SelfTestInput {
  /** IMDb id (`tt0241527`) or a TMDb id. */
  id: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  /** Optional: open this host page instead of asking the source for a link (when the source link call is blocked). */
  pageUrl?: string;
}

export interface RunView {
  id: string;
  input: SelfTestInput;
  running: boolean;
  startedAt: number;
  finishedAt: number | null;
  steps: StepView[];
  /** `passed`, `failed`, `stopped`, `timed out`, or null while running. */
  outcome: string | null;
  error: string | null;
  frames: number;
}

export interface SelfTestDeps {
  role?: "ADMIN" | "USER";
  store?: CacheStore;
  lookup?: (q: { type: "movie" | "tv"; imdbId?: string; tmdbId?: number; season?: number; episode?: number }, o: { store: CacheStore }) => Promise<SourceServer[]>;
  link?: (key: string) => Promise<{ link: string }>;
  capture?: (pageUrl: string, adapter: HostAdapter, opts: { onFrame: (f: { data: string; url: string }) => void; signal: AbortSignal }) => Promise<CaptureResult>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const STEP_TITLES: Array<[string, string]> = [
  ["source", "Source lookup"],
  ["adapter", "Pick the host"],
  ["capture", "Open the host page (Camoufox)"],
  ["probe", "Probe the media URL"],
  ["headers", "Headers for replay"],
];

const MAX_FRAMES = 40;

interface RunState {
  id: string;
  input: SelfTestInput;
  running: boolean;
  startedAt: number;
  finishedAt: number | null;
  steps: StepView[];
  frames: Frame[];
  seq: number;
  /** Frames sent since the run started (the kept list is trimmed at the end). */
  frameCount: number;
  outcome: string | null;
  error: string | null;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
}

let current: RunState | null = null;

const freshSteps = (): StepView[] => STEP_TITLES.map(([id, title]) => ({ id, title, state: "pending", detail: "", cache: null }));

const step = (state: RunState, id: string): StepView => state.steps.find((s) => s.id === id)!;

const setStep = (state: RunState, id: string, patch: Partial<StepView>): void => {
  Object.assign(step(state, id), patch);
};

export function selfTestView(afterSeq = 0): { run: RunView | null; frames: Frame[] } {
  if (!current) return { run: null, frames: [] };
  const s = current;
  const { abort, timer, frames, ...rest } = s;
  void abort;
  void timer;
  return { run: { ...rest, frames: s.frameCount }, frames: frames.filter((f) => f.seq > afterSeq) };
}

export const isSelfTestRunning = (): boolean => !!current?.running;

/** Stop the run now: the browser gets SIGKILL (its whole process group), the running step fails with `reason`. */
export function stopSelfTest(reason = "stopped by the admin"): { ok: true } {
  const state = current;
  if (!state || !state.running) return { ok: true };
  state.abort.abort();
  const running = state.steps.find((s) => s.state === "running");
  if (running) {
    running.state = "fail";
    running.detail = reason;
  }
  finish(state, /timed out/i.test(reason) ? "timed out" : "stopped", reason);
  return { ok: true };
}

function finish(state: RunState, outcome: string, error: string | null): void {
  state.running = false;
  state.finishedAt = Date.now();
  state.outcome = outcome;
  state.error = error;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  // In memory only: the last frame stays for the page, the rest is dropped.
  state.frames = state.frames.slice(-1);
  console.log(`[webdl] test mode ${state.id}: ${outcome}${error ? ` (${error})` : ""}`);
}

/** Start one run. Rejects with 409 when a run is already going and 403 for a non-admin. */
export function startSelfTest(input: SelfTestInput, deps: SelfTestDeps = {}): RunView {
  if ((deps.role ?? "ADMIN") !== "ADMIN") throw new HttpError(403, "Admin only");
  if (current?.running) throw new HttpError(409, "a test is already running");
  const id = randomUUID();
  const state: RunState = {
    id,
    input,
    running: true,
    startedAt: Date.now(),
    finishedAt: null,
    steps: freshSteps(),
    frames: [],
    seq: 0,
    frameCount: 0,
    outcome: null,
    error: null,
    abort: new AbortController(),
    timer: null,
  };
  current = state;
  const timeoutMs = deps.timeoutMs ?? 180_000;
  state.timer = setTimeout(() => {
    if (current === state && state.running) stopSelfTest(`timed out after ${Math.round(timeoutMs / 1000)} s: the browser was closed`);
  }, timeoutMs);
  console.log(`[webdl] test mode ${id}: ${input.type} ${input.id}${input.season ? ` S${input.season}E${input.episode}` : ""}`);
  void execute(state, deps).catch((e) => {
    if (state.running) {
      const message = e instanceof Error ? e.message : String(e);
      fail(state, message);
    }
  });
  const { run } = selfTestView(0);
  return run!;
}

/** Wait for the current run to finish (tests). */
export async function selfTestSettled(timeoutMs = 5000): Promise<void> {
  const state = current;
  if (!state) return;
  const deadline = Date.now() + timeoutMs;
  while (state.running && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

function fail(state: RunState, reason: string): void {
  if (!state.running) return;
  const running = state.steps.find((s) => s.state === "running");
  if (running) {
    running.state = "fail";
    running.detail = running.detail ? `${running.detail} — ${reason}` : reason;
  }
  finish(state, "failed", reason);
}

const cacheLabel = (hit: { ageMs: number } | null) => (hit ? (`hit` as const) : ("miss" as const));
const cacheDetail = (hit: { ageMs: number } | null) => (hit ? `cache hit (${fmtAge(hit.ageMs)})` : "cache miss");

/**
 * The reason a host page produced nothing, in one sentence that names the block and what the browser showed.
 * No stack traces: the admin reads a sentence, not a class name.
 */
export function blockedReason(capture: CaptureResult, label: string): string {
  const html = (capture.html ?? "").toLowerCase();
  const title = (capture.title || capture.finalUrl || "the page").slice(0, 120);
  if (html.includes("hcaptcha") || html.includes("h-captcha") || html.includes("hcaptcha.com")) {
    return `${label} showed an hCaptcha frame that never cleared (the browser stayed on "${title}").`;
  }
  if (capture.challenge === "unsolved" || /just a moment|checking your browser|attention required|ddos-guard/.test(html)) {
    return `${label} blocked the browser with a challenge page that never passed (the browser stayed on "${title}").`;
  }
  if (/voe/i.test(label) && !html.includes("pass_md5")) {
    return `The ${label} page had no pass_md5 token, so the adapter could not build a link (the browser showed "${title}").`;
  }
  return `${label} loaded "${title}" but the player never asked for a video file (the link is dead or the player changed).`;
}

/** One short sentence for a step, no file paths and no class names: the admin reads the reason, not a trace. */
export function plainReason(message: string): string {
  const first = message
    .replace(/\/workspace\/[^\s,;)]+/g, "…")
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=\.)\s+/)[0];
  return (first.length > 220 ? `${first.slice(0, 217)}…` : first).replace(/\.$/, "");
}

async function execute(state: RunState, deps: SelfTestDeps): Promise<void> {
  const store = deps.store ?? defaultStore();
  const lookup = deps.lookup ?? ((q, o) => primesrcProvider.lookup(q, o));
  const link = deps.link ?? ((key: string) => primesrcProvider.link(key));
  const doFetch = deps.fetchImpl ?? fetch;
  const query = {
    type: state.input.type,
    imdbId: /^tt\d+$/i.test(state.input.id) ? state.input.id : undefined,
    tmdbId: /^tt\d+$/i.test(state.input.id) ? undefined : Number(state.input.id),
    season: state.input.type === "tv" ? state.input.season : undefined,
    episode: state.input.type === "tv" ? state.input.episode : undefined,
  };

  // 1 — the real source call.
  setStep(state, "source", { state: "running" });
  const sourceKey = keys.source(query, primesrcProvider.baseUrl());
  const sourceHit = await getEntry<SourceServer[]>(sourceKey, store);
  setStep(state, "source", { cache: cacheLabel(sourceHit), detail: cacheDetail(sourceHit) });
  const servers = await lookup(query, { store });
  if (!servers.length) return fail(state, "The source returned no servers for this id.");
  setStep(state, "source", {
    state: "pass",
    detail: `${servers.length} server(s): ${servers.map((s) => s.name).join(", ")} · ${cacheDetail(sourceHit)}`,
    cache: cacheLabel(sourceHit),
  });

  // 2 — the first server a host adapter handles (or the adapter of a host page given by hand).
  setStep(state, "adapter", { state: "running" });
  const rows = mapSourceServers(servers);
  const picked = rows.find((r) => r.supported);
  const skipped = rows.filter((r) => !r.supported).map((r) => r.name);
  const override = state.input.pageUrl?.trim() || "";
  const overrideAdapter = override ? findAdapter(override) : null;
  if (!override && !picked) {
    return fail(state, `No server has a host adapter (${servers.map((s) => s.name).join(", ")}).`);
  }
  if (override && !overrideAdapter) {
    return fail(state, `No host adapter handles ${new URL(override).hostname}.`);
  }
  const adapter = (overrideAdapter ?? adapterForSourceName(picked!.name))!;
  setStep(state, "adapter", {
    state: "pass",
    detail: override
      ? `${adapter.label} (${adapter.id}) from the host page URL given by hand`
      : `${picked!.name} → ${adapter.id} (first supported)${skipped.length ? ` · skipped: ${skipped.join(", ")} (no adapter)` : ""}`,
  });

  // 3 — the host page: cached link first, otherwise Camoufox with live frames.
  setStep(state, "capture", { state: "running" });
  let pageUrl = override;
  if (!pageUrl) {
    let found: { link: string };
    try {
      found = await link(picked!.key);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return fail(
        state,
        /challenge/i.test(message)
          ? `The source refused the ${picked!.name} link with a Cloudflare challenge, so the host page never opened.`
          : `The source did not return a ${picked!.name} link: ${plainReason(message)}.`,
      );
    }
    pageUrl = found.link;
  }
  const linkKey = keys.link(pageUrl);
  // A host page given by hand is a browser test: always open it, even when a link for it is cached.
  const linkHit = override ? null : await getEntry<CachedLink>(linkKey, store);
  let stream: ResolvedStream;
  let capture: CaptureResult | null = null;
  let total = 0;
  if (linkHit) {
    stream = linkHit.value.stream as ResolvedStream;
    total = linkHit.value.total;
    setStep(state, "capture", { cache: "hit", detail: `cache hit (${fmtAge(linkHit.ageMs)}): no browser started` });
  } else {
    setStep(state, "capture", { cache: "miss", detail: "cache miss: resolving" });
    const onFrame = (f: { data: string; url: string }) => {
      state.seq += 1;
      state.frameCount += 1;
      state.frames.push({ seq: state.seq, url: f.url, data: f.data });
      if (state.frames.length > MAX_FRAMES) state.frames.splice(0, state.frames.length - MAX_FRAMES);
    };
    try {
      capture = deps.capture
        ? await deps.capture(pageUrl, adapter, { onFrame, signal: state.abort.signal })
        : await capturePage({
            pageUrl,
            host: adapter.id,
            clickText: adapter.clickText,
            settleMs: adapter.settleMs,
            frames: true,
            onFrame,
            signal: state.abort.signal,
            timeoutMs: 120_000,
          });
    } catch (e) {
      if (e instanceof WebdlError && e.code === "engine-unavailable") return fail(state, e.message);
      if (state.abort.signal.aborted) return fail(state, "The run was stopped and the browser was closed.");
      return fail(state, plainReason(e instanceof Error ? e.message : String(e)));
    }
    const pickedStream = adapter.pick({
      pageUrl,
      finalUrl: capture.finalUrl || pageUrl,
      html: capture.html,
      title: capture.title,
      requests: capture.requests,
      userAgent: capture.userAgent,
      cookies: capture.cookies,
      challenge: capture.challenge,
    });
    if (!pickedStream) return fail(state, blockedReason(capture, adapter.label));
    stream = pickedStream;
    setStep(state, "capture", { detail: `${stream.url.slice(0, 90)}${stream.url.length > 90 ? "…" : ""} · ${stream.kind}` });
  }
  setStep(state, "capture", { state: "pass" });

  // 4 — prove it is a stream: one ranged request, the status, the total, the type and real bytes.
  setStep(state, "probe", { state: "running" });
  const probe = await doFetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    redirect: "follow",
    signal: AbortSignal.any([state.abort.signal, AbortSignal.timeout(20_000)]),
  }).catch((e: unknown) => {
    throw new Error(`The media request failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  const body = Buffer.from(await probe.arrayBuffer());
  const first = body.subarray(0, 16);
  const hex = [...first].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const contentRange = probe.headers.get("content-range") ?? "";
  const rangeTotal = /\/\s*(\d+)\s*$/.exec(contentRange);
  if (probe.status !== 200 && probe.status !== 206) {
    return fail(state, `The media URL answered HTTP ${probe.status}, so this is not a playable stream.`);
  }
  if (first.length < 16) {
    return fail(state, `The media URL answered HTTP ${probe.status} but sent ${first.length} byte(s), so the stream is empty.`);
  }
  if (rangeTotal) total = Number(rangeTotal[1]);
  setStep(state, "probe", {
    state: "pass",
    detail: `HTTP ${probe.status} · ${body.length} byte(s) read · Content-Range ${contentRange || "(none)"} · ${
      probe.headers.get("content-type") ?? "content type not sent"
    } · first 16 bytes ${hex}`,
  });

  // 5 — the headers, ready to replay, cookie never printed.
  setStep(state, "headers", { state: "running" });
  const headers = redactedForLog(stream.headers);
  const names = Object.keys(headers);
  setStep(state, "headers", {
    state: "pass",
    detail: names.length
      ? `${names.map((k) => (k.toLowerCase() === "cookie" ? "Cookie: [redacted]" : `${k}: ${headers[k].slice(0, 80)}`)).join(" · ")}`
      : "The host asked for no extra headers.",
  });

  // A real link, probed: keep it for the downloader's five minutes, like any other resolve.
  if (!stream.live) await putEntry(linkKey, { stream, total } satisfies CachedLink, ttlFor("link"), store);
  finish(state, "passed", null);
}
