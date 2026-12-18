/**
 * Host-download jobs: the resolved stream is fetched as a plain HTTP file (resumable, verified, probed) into a temp file,
 * moved to the download folder and imported, so the existing library importer picks it up (TMDB match, subtitles,
 * scanning) exactly like a finished torrent.
 *
 * Rows use a synthetic info hash `web:<sha1>` (the column is unique and non-null in the schema). They are not torrents:
 * `src/app/api/admin/downloads/[id]` routes their actions here.
 */
import "server-only";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/server/db";
import { getSettings } from "@/server/settings";
import { freeBytes, formatBytes } from "@/server/torrents/storage";
import { safePathSegment } from "@/server/torrents/metainfo";
import { importDownload } from "@/server/library/importer";
import { getMovie, getTv } from "@/server/tmdb";
import { ffmpegHeaderBlock } from "./media";
import { titleFromTmdb, type TmdbTitleData } from "./titles";
import { listStates, readState, redactedHeaders, removeState, stateFileFor, type TransferState } from "./resume";
import { cleanHlsTemp, downloadHls } from "./hls";
import { resolveHostUrl, type ResolveResult } from "./resolve";
import { killedBySignal, startCaptureSession, type CaptureOptions, type CaptureSession, type HandoffEvent } from "./engine";
import { maskSourceUrl } from "./mask";
import { clickHandoff, handoffSeconds, openHandoff, type HandoffHandle } from "./handoff";
import { findCalibration, saveCalibration, SOURCE_CALIBRATION_HOST } from "./calibration";
import { SOURCE_CLICK_CLEARED } from "./sources/session";
import { aimSentence, challengeSentence, nopechaLine, type ChallengeAim } from "./types";
import { adapterForSourceName, mapSourceServers, type SourceServerView } from "./hosts";
import { downloadFile } from "./transfer";
import { JobQueue, browserConcurrencyFrom, maxJobsFrom, planSweep } from "./queue";
import { loadWebdlConfig } from "./config";
import { hasJobFiles, removeJobTemp } from "./cleanup";
import { findSource, firstWorking, orderedSources, primesrcProvider, sourceProviders } from "./sources";
import { primesrcLinkUrl } from "./sources/primesrc";
import { vidriftProvider } from "./sources/vidrift";
import { lookupRouteLabel, lookupServers, type SourceLink, type SourceLookup } from "./sources/types";
import type { SourceProvider, SourceQuery } from "./sources/types";
import { WebdlError, type ResolvedStream } from "./types";

export const WEB_HASH_PREFIX = "web:";
/** Stored in `Download.magnet` for host rows: the page URL, so a paused job can be resolved again. */
export const PAGE_PREFIX = "webdl:";
export const isHostDownload = (infoHash: string | null | undefined): boolean => !!infoHash?.startsWith(WEB_HASH_PREFIX);

const RESOLUTION_TTL = 15 * 60_000;
const MIN_FREE_BYTES = 256 * 1024 * 1024;
const PROGRESS_EVERY = 1_000;

interface SavedResolution {
  at: number;
  stream: ResolvedStream;
  title?: string;
  /** One plain line about the resolve (the challenge result), kept for the job detail. */
  note?: string;
}

interface Job {
  id: string;
  /** HTTP transfer (mp4): stopped with abort. */
  abort?: AbortController;
  /** HLS copy: stopped with a signal. */
  proc?: ChildProcessByStdio<null, Readable, Readable>;
  temp: string;
  final: string;
  lastPersist: number;
  stderr?: string;
  durationSec?: number;
  stopping?: "paused" | "error" | "cancelled";
}

const g = globalThis as unknown as {
  __riftWebdl?: {
    resolutions: Map<string, SavedResolution>;
    byPage: Map<string, SavedResolution>;
    jobs: Map<string, Job>;
    /** Waiting line + slots, shared across hot reloads. */
    queue: JobQueue;
    /** How to start a queued job when its slot comes. */
    runners: Map<string, () => void>;
    /** The browser line: one browser per row, and only WEB_DL_BROWSER_CONCURRENCY rows at a time. */
    browsers: JobQueue;
    /** How to start a row that is waiting for a browser. */
    browserRunners: Map<string, () => void>;
    /** Bytes per second, measured from progress updates. */
    speeds: Map<string, { bytes: number; at: number; bps: number }>;
  };
};
const state = (g.__riftWebdl ??= {
  resolutions: new Map(),
  byPage: new Map(),
  jobs: new Map(),
  queue: new JobQueue(maxJobsFrom()),
  runners: new Map(),
  browsers: new JobQueue(browserConcurrencyFrom()),
  browserRunners: new Map(),
  speeds: new Map(),
});

const maxJobs = () => maxJobsFrom();

/**
 * Read the downloader settings for the next row, and give the browser line the limit in force now. Called before a row
 * starts, so a value saved on the admin page applies to that row: no container recreate, no restart.
 */
async function refreshWebdlSettings(): Promise<void> {
  const cfg = await loadWebdlConfig();
  const before = state.browsers.limitValue;
  state.browsers.setLimit(cfg.browserConcurrency);
  if (cfg.browserConcurrency !== before) console.log(`[webdl] browsers at once: ${cfg.browserConcurrency} (from ${before})`);
  // A higher limit means a row that waited for a browser can start now.
  if (state.browsers.size < cfg.browserConcurrency) pumpBrowsers();
}

/** Speed for the panel: a smoothed mean so one burst does not swing it. */
function noteProgress(id: string, bytes: number): void {
  const prev = state.speeds.get(id);
  const now = Date.now();
  if (!prev) state.speeds.set(id, { bytes, at: now, bps: 0 });
  else if (now - prev.at >= 500) {
    const bps = Math.max(0, (bytes - prev.bytes) / ((now - prev.at) / 1000));
    state.speeds.set(id, { bytes, at: now, bps: prev.bps ? prev.bps * 0.6 + bps * 0.4 : bps });
  }
}

/** Bytes per second of every running host transfer, by row id. */
export function hostDownloadSpeeds(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, s] of state.speeds) out[id] = Math.round(s.bps);
  return out;
}

/**
 * Take a browser slot for a row, or put the row in line. One browser per row: the source call and the host page share it,
 * and the row releases it in its `finally`, so a finished or failed row never keeps one alive.
 */
function startRowBrowser(id: string, run: () => void): boolean {
  state.browserRunners.set(id, run);
  const started = state.browsers.add(id);
  if (!started) {
    const where = `${state.browsers.size}/${state.browsers.limitValue} in use`;
    console.log(`[webdl] ${id}: waiting for a free browser (#${state.browsers.position(id)}, ${where})`);
    void db.download
      .update({ where: { id }, data: { status: "queued", note: `waiting for a free browser · ${where}` } })
      .catch(() => {});
    return false;
  }
  run();
  return true;
}

/** A row lost its browser: free the slot and start the next row in line. */
function releaseBrowser(id: string): void {
  state.browsers.finish(id);
  state.browserRunners.delete(id);
  pumpBrowsers();
}

/** Start the rows that waited for a browser while a slot is free. */
function pumpBrowsers(): void {
  for (;;) {
    if (state.browsers.size >= state.browsers.limitValue) return;
    const next = state.browsers.next();
    if (!next) return;
    const run = state.browserRunners.get(next);
    state.browserRunners.delete(next);
    if (!run) {
      state.browsers.finish(next);
      continue;
    }
    console.log(`[webdl] ${next}: starting with the free browser (${state.browsers.size}/${state.browsers.limitValue} in use)`);
    try {
      run();
    } catch (e) {
      console.error(`[webdl] could not start ${next}: ${errMsg(e)}`);
      state.browsers.finish(next);
      void db.download.update({ where: { id: next }, data: { status: "error", error: `Could not start: ${errMsg(e)}` } }).catch(() => {});
    }
  }
}

/** A job left a slot: forget it, then start the next one in line. */
function releaseJob(id: string): void {
  state.jobs.delete(id);
  state.queue.finish(id);
  state.runners.delete(id);
  state.speeds.delete(id);
  pumpQueue();
}
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * What a download row must give the source call: a browser it keeps open, the frame store the row shows, and the waiting
 * card. This is the only way a row asks the source for a link: without a live session the owner's click could never reach
 * the page, so the call throws instead of silently running one-shot.
 */
export interface RowSourceLive {
  session: (opts: CaptureOptions) => CaptureSession;
  onHandoff: (event: HandoffEvent) => void;
  frames: true;
  onFrame: (frame: { data: string; url: string }) => void;
  onFrameError?: (reason: string) => void;
  handoffMs: number;
  /** The page was classified: the row says which Cloudflare page it met while it still waits. */
  onChallenge?: (info: { note: string; aim?: ChallengeAim }) => void;
  /** Title ids and server name when the row has them: the embed page is tried before the protected link endpoint. */
  query?: import("./sources/types").SourceQuery;
  serverName?: string | null;
  /** Which source provider the row's key belongs to; omitted = PrimeSrc. */
  provider?: string;
}

export async function linkFromSourceRow(key: string, live: RowSourceLive, gosUrl?: string | null): Promise<SourceLink> {
  if (!live || typeof live.session !== "function") {
    throw new WebdlError(
      "A source call from a download row needs its live session first: without it no click can reach the page.",
      500,
      "source-no-session",
    );
  }
  const options = {
    gosUrl,
    handoffMs: live.handoffMs,
    onHandoff: live.onHandoff,
    onChallenge: live.onChallenge,
    frames: { onFrame: live.onFrame, onFrameError: live.onFrameError },
    session: live.session,
    query: live.query,
    serverName: live.serverName,
  };
  if (live.provider && live.provider !== "primesrc") {
    const provider = findSource(live.provider);
    if (!provider) throw new WebdlError(`Unknown source "${live.provider}".`, 400, "source-unknown");
    if (provider.id === "vidrift") return vidriftProvider.link(key, options);
    return provider.link(key, options);
  }
  return primesrcProvider.link(key, options);
}

/** Temp files live under the download folder, so a failed job never leaves bytes in the library. */
export const tempDirFor = (downloadDir: string) => path.join(downloadDir, "temp");
export const tempFileFor = (downloadDir: string, id: string) => path.join(tempDirFor(downloadDir), `${id}.part`);
/**
 * The newest live frame of a job, overwritten in place: one small JPEG, never a folder of them. It sits with the job's
 * temp files, so the existing cleanup deletes it with the job and nothing is left behind.
 */
export const frameFileFor = (downloadDir: string, id: string) => path.join(tempDirFor(downloadDir), `${id}.frame.jpg`);
export const frameMetaFileFor = (downloadDir: string, id: string) => path.join(tempDirFor(downloadDir), `${id}.frame.json`);

/**
 * The folder the sidecar writes its challenge pictures to, relative to the repo: one viewport PNG per click attempt, with
 * the aim point drawn on it. A missed click is then an image the admin can open, not only a sentence in the log.
 */
export const CHALLENGE_DEBUG_PREFIX = "perf/";

/**
 * The absolute path of one challenge picture the sidecar named, or null when the name is not a file under `perf/`.
 *
 * The admin page uses this to open the picture of a missed aim. Only a plain relative path that stays inside `perf/` is
 * accepted: no absolute path, no `..`, no empty part, and the resolved file must really sit under `perf/`.
 */
export function challengeDebugFile(named: string | null | undefined): string | null {
  const raw = (named ?? "").trim().replace(/\\/g, "/");
  if (!raw.startsWith(CHALLENGE_DEBUG_PREFIX)) return null;
  if (raw.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  const root = path.resolve(process.cwd(), "perf");
  const file = path.resolve(process.cwd(), raw);
  return file.length > root.length + 1 && file.startsWith(root + path.sep) ? file : null;
}

/**
 * The failure a row shows. A challenge failure ends with the one thing the owner can do about it: open Calibrations.
 * Every other failure keeps its own words.
 */
export function rowErrorText(message: string): string {
  const text = message.trim();
  if (/open Calibrations/i.test(text)) return text;
  // A challenge that cleared and left an empty page is not a click problem: Calibrations would not fix it.
  if (/^cleared, page empty/i.test(text)) return text;
  const challenge = /challenge|turnstile|no click came|just a moment|attention required|captcha/i.test(text);
  return challenge ? `${text.replace(/\.$/, "")}. open Calibrations to fix this host` : text;
}

/** The stderr tail a sidecar failure carries, for the row note. Null when the failure has none. */
export function stderrTailOf(e: unknown): string | null {
  const ending = (e as { ending?: { stderr?: string[] } } | null)?.ending;
  const lines = (ending?.stderr ?? []).filter((l) => l.trim());
  return lines.length ? lines.slice(-20).join("\n") : null;
}

/**
 * Write the newest live frame of a job over the one file it owns, plus the URL it shows. A frame is small (a JPEG taken by
 * the browser itself), so the admin poll reads two tiny files and nothing piles up.
 */
async function writeLiveFrame(downloadDir: string, id: string, frame: { data: string; url: string }): Promise<void> {
  await mkdir(tempDirFor(downloadDir), { recursive: true });
  await writeFile(frameFileFor(downloadDir, id), Buffer.from(frame.data, "base64"));
  await writeFile(frameMetaFileFor(downloadDir, id), JSON.stringify({ url: frame.url, at: Date.now() }));
}

export interface HostResolutionView {
  resolutionId: string;
  host: string;
  pageUrl: string;
  kind: ResolvedStream["kind"];
  url: string;
  variants: { url: string; resolution?: string; bandwidth?: number }[];
  /** Header names that will be replayed; values stay on the server. */
  headerNames: string[];
  hasCookies: boolean;
  durationSec?: number;
  live: boolean;
  notes: string[];
  challenge: string;
  title: string;
}

function view(resolutionId: string, r: ResolveResult): HostResolutionView {
  const s = r.stream;
  return {
    resolutionId,
    host: s.host,
    pageUrl: s.pageUrl,
    kind: s.kind,
    url: s.url,
    variants: s.variants.map((v) => ({ url: v.url, resolution: v.resolution, bandwidth: v.bandwidth })),
    headerNames: Object.keys(s.headers),
    hasCookies: "Cookie" in s.headers,
    durationSec: s.durationSec,
    live: !!s.live,
    notes: s.notes,
    challenge: r.capture.challenge ?? "unknown",
    title: r.capture.title,
  };
}

/** Keep a resolved URL + its headers so a start or a second call does not open the browser again. */
function remember(alias: string | undefined, saved: SavedResolution): void {
  state.byPage.set(saved.stream.pageUrl, saved);
  if (alias) state.byPage.set(alias, saved);
  for (const [k, v] of state.byPage) if (Date.now() - v.at > RESOLUTION_TTL) state.byPage.delete(k);
}

/** Resolve a watch URL and keep the result (with its cookies) server-side for the follow-up "start" call. */
export async function resolveForAdmin(rawUrl: string): Promise<HostResolutionView> {
  await refreshWebdlSettings();
  const r = await resolveHostUrl(rawUrl);
  const id = randomUUID();
  const saved: SavedResolution = { at: Date.now(), stream: r.stream, title: r.capture.title, note: resolveNote(r) };
  state.resolutions.set(id, saved);
  remember(rawUrl, saved);
  for (const [k, v] of state.resolutions) if (Date.now() - v.at > RESOLUTION_TTL) state.resolutions.delete(k);
  return view(id, r);
}

export interface FromIdInput extends SourceQuery {
  /** Adapter id or a server name from the source ("voe", "Filemoon"). When set, the server is resolved straight away. */
  host?: string;
  /** Source provider id: "primesrc" (default) or "vidrift". Omitted keeps PrimeSrc. */
  source?: string;
}

export interface FromIdResult {
  source: string;
  /** How the source list was obtained: `via the primesrc api` or `via the page's source table`. */
  route: string;
  /** The item page that was rendered, and the title it printed (the page route). */
  pageUrl?: string;
  pageTitle?: string;
  /** Every server the source listed, with the adapter that would handle it (null = unsupported). */
  servers: SourceServerView[];
  /** Names the source listed that no adapter handles. The rest is still usable. */
  skipped: { name: string; key: string }[];
  /** Present when `host` was given and that server resolved. */
  resolution?: HostResolutionView;
}

const normalise = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

  /**
   * Look a title up by id (TMDb or IMDb) instead of a pasted URL: ask the source for its servers, then, when the operator
   * picked a host, turn that server's key into the host page and resolve it with the normal engine. The page-URL path stays
   * as it is; this only finds the page.
   *
   * The route is the site's own api by default (`/api/v1/s` for the list, `/api/v1/l` for the key). The item page is only
   * read when `WEB_DL_SOURCE_ROUTE=page`, or as the switch-guarded fallback. Servers an adapter cannot open are reported
   * in `skipped`, never resolved.
   */
export async function fromIdForAdmin(input: FromIdInput): Promise<FromIdResult> {
  await refreshWebdlSettings();
  const explicit = input.source ? findSource(input.source) : null;
  if (input.source && !explicit) {
    const names = sourceProviders.map((p) => p.id).join(", ");
    throw new WebdlError(`Unknown source "${input.source}". Choose one of: ${names}.`, 400, "source-unknown");
  }
  const providers = explicit ? [explicit] : orderedSources();
  if (!providers.length) throw new WebdlError("No source provider is configured.", 400, "source-unknown");

  const lookup = async (provider: SourceProvider): Promise<SourceLookup> =>
    provider.lookupResult
      ? await provider.lookupResult(input)
      : { servers: await provider.lookup(input), route: { id: "api", label: `via the ${provider.label} source` } };

  const build = (provider: SourceProvider, found: SourceLookup): FromIdResult => {
    const views = mapSourceServers(lookupServers(found));
    // The provider already dropped what no adapter handles and named it; a page-route answer may still carry some.
    const skipped = Array.isArray(found?.skipped) && found.skipped.length
      ? found.skipped
      : views.filter((v) => !v.adapter).map((v) => ({ name: v.name, key: v.key }));
    return {
      source: provider.id,
      route: lookupRouteLabel(found),
      ...(found?.pageUrl ? { pageUrl: found.pageUrl } : {}),
      ...(found?.pageTitle ? { pageTitle: found.pageTitle } : {}),
      servers: views,
      skipped,
    };
  };

  const logFail = (provider: SourceProvider, error: unknown) => {
    console.log(
      `[webdl] source ${provider.id} failed (${error instanceof Error ? error.message : String(error)}); trying the next source`,
    );
  };

  if (!input.host) {
    const hit = await firstWorking(
      providers,
      async (provider) => ({ provider, found: await lookup(provider) }),
      ({ found }) => mapSourceServers(lookupServers(found)).some((v) => v.supported),
      logFail,
    );
    if (!hit) {
      const names = providers.map((p) => p.id).join(", ");
      throw new WebdlError(`No source listed a usable server for this title (tried: ${names}).`, 404, "source-empty");
    }
    return build(hit.provider, hit.result.found);
  }

  const hostInput = input.host;
  const wanted = normalise(hostInput);
  const hit = await firstWorking(
    providers,
    async (provider) => {
      const found = await lookup(provider);
      const views = mapSourceServers(lookupServers(found));
      const matched = views.find(
        (v) => v.adapter && (v.adapter === wanted || normalise(v.name) === wanted || normalise(v.name).includes(wanted)),
      );
      // In auto mode a later source is the fallback: if it does not list the host the first source offered, use its first
      // supported server instead of failing the whole lookup.
      const choice = matched ?? (providers.indexOf(provider) > 0 ? views.find((v) => v.supported) : undefined);
      if (!choice) {
        const names = views.map((v) => v.name).join(", ") || "none";
        throw new WebdlError(`The source has no server for "${hostInput}". It listed: ${names}.`, 404, "source-no-host");
      }
      const linkOptions = {
        gosUrl: choice.gosUrl,
        token: choice.token,
        query: {
          type: input.type,
          tmdbId: input.tmdbId,
          imdbId: input.imdbId,
          season: input.season,
          episode: input.episode,
        },
        serverName: choice.name,
      };
      const link =
        provider.id === "primesrc"
          ? await primesrcProvider.link(choice.key, linkOptions)
          : await provider.link(choice.key, linkOptions);
      const r = await resolveHostUrl(link.link, { linkSession: link });
      return { found, link, r };
    },
    () => true,
    logFail,
  );
  if (!hit) throw new WebdlError(`No source could resolve "${hostInput}".`, 404, "source-no-host");
  const result = build(hit.provider, hit.result.found);
  const { link, r } = hit.result;
  const id = randomUUID();
  const saved: SavedResolution = { at: Date.now(), stream: r.stream, title: r.capture.title, note: resolveNote(r) };
  state.resolutions.set(id, saved);
  remember(link.link, saved);
  for (const [k, v] of state.resolutions) if (Date.now() - v.at > RESOLUTION_TTL) state.resolutions.delete(k);
  result.resolution = view(id, r);
  return result;
}

export interface StartHostInput {
  resolutionId?: string;
  url?: string;
  /** Start from a source server key instead of a page URL: the source call runs inside this row's own browser. */
  source?: { key: string; gosUrl?: string | null } & { provider?: string };
  /**
   * Already-resolved media URL plus the headers it needs. Skips resolution completely: no browser, no page load. Used by
   * the CLI after a successful resolve, and by retries when the stream URL is still fresh.
   */
  stream?: ResolvedStream;
  /** Title text for the folder name (from TMDB in the wizard). */
  name?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv";
  season?: number;
  episode?: number;
  createdBy?: string;
  /** Cap the download (bytes). The CLI uses this to keep a live run small; the wizard never sets it. */
  limitBytes?: number;
  /**
   * TEST ONLY: accept a page on 127.0.0.1/localhost, for the in-repo fixture host. Production callers never set it.
   */
  allowLocalHosts?: boolean;
}

/** Statuses a host row can hold while its job still owns the browser or the queue. */
export const HOST_ACTIVE_STATUSES = ["queued", "downloading", "metadata", "waiting"] as const;

/**
 * The plain lines a waiting row shows. One place, so the row, the log and the tests say the same words.
 * `host` is the page's hostname (what the owner recognises), not the adapter id.
 */
export const pageHost = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

export const handoffNotes = {
  waiting: (host: string, secondsLeft: number) => `waiting for your click · ${host} · ${Math.max(0, Math.round(secondsLeft))} s left`,
  cleared: (seconds: number) => `cleared by hand after ${Math.max(0, Math.round(seconds))} s`,
  rejected: (reason?: string) => reason || "the page did not clear after that click",
  noClick: (seconds: number) => `challenge: unsolved after ${Math.max(0, Math.round(seconds))} s — no click came`,
};

export interface HostDownloadView {
  id: string;
  name: string;
  status: string;
  savePath: string;
  tempPath: string;
  size?: number;
}

/**
 * One plain line for the job detail when the browser had to deal with a challenge page (cleared, clicked or unsolved).
 * A page with no challenge says nothing: the job detail stays clean.
 */
function resolveNote(r: ResolveResult): string | undefined {
  const info = r.capture.challengeInfo;
  // The generic engine says what it found in plain words: that line belongs in the row, next to the challenge line.
  const found = r.stream.notes.find((note) => note.startsWith("found ") || note.startsWith("generic engine:"));
  // The page went away and came back: the row says how many relaunches or fresh pages that took.
  const recovered = r.stream.notes.find((note) => note.startsWith("page lost:"));
  const challenge = info && info.how !== "none" ? challengeSentence(info) : null;
  return joinNotes([challenge, recovered ?? null, found ?? null]) ?? undefined;
}

/** The row note from its parts: no repeats, no empty pieces, at most one line. */
export function joinNotes(parts: Array<string | null | undefined>): string | null {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of parts) {
    const text = (part ?? "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    kept.push(text);
  }
  return kept.length ? kept.join(" · ") : null;
}

/** A cached stream for the same page or URL, when one is still fresh (the "skip resolution" path). */
export function cachedStream(key: string): ResolvedStream | undefined {
  const hit = state.byPage.get(key);
  if (!hit || Date.now() - hit.at > RESOLUTION_TTL) return undefined;
  return hit.stream;
}

/** A stream rebuilt from the state file: the signed URL the last run used, tried again before any browser opens. */
function stateStream(st: TransferState): ResolvedStream {
  return {
    host: "saved",
    pageUrl: st.pageUrl ?? "",
    kind: st.kind === "hls" ? "hls" : "mp4",
    url: st.url,
    variants: [],
    headers: st.headers,
    notes: ["resumed from the state file"],
  };
}

/** Title and year from the TMDB id when one was given; the page title, then the host name, when it fails. */
async function titleFor(input: StartHostInput, stream: ResolvedStream, pageTitle?: string): Promise<{ base: string; year?: number }> {
  if (input.tmdbId) {
    try {
      const type = input.mediaType ?? "movie";
      const data = type === "tv" ? await getTv(input.tmdbId) : await getMovie(input.tmdbId);
      const named = titleFromTmdb(data as TmdbTitleData, type, input.season ?? undefined, input.episode ?? undefined);
      if (named) return named;
    } catch (e) {
      console.warn(`[webdl] TMDb lookup for ${input.tmdbId} failed, using the title text: ${errMsg(e)}`);
    }
  }
  const name = input.name?.trim() || pageTitle?.trim() || `host-${stream.host}`;
  return { base: name, year: undefined };
}

export async function startHostDownload(input: StartHostInput): Promise<HostDownloadView> {
  await refreshWebdlSettings();
  let saved: SavedResolution | undefined;
  if (input.stream) {
    saved = { at: Date.now(), stream: input.stream, title: input.name };
  } else if (input.resolutionId) {
    saved = state.resolutions.get(input.resolutionId);
    if (saved && Date.now() - saved.at > RESOLUTION_TTL) saved = undefined;
    if (saved) state.resolutions.delete(input.resolutionId);
  }
  if (!saved && input.url) {
    const fresh = cachedStream(input.url);
    if (fresh) {
      console.log(`[webdl] using the cached stream for ${input.url} (no browser)`);
      saved = { at: Date.now(), stream: fresh, title: input.name };
    }
  }
  const s = await getSettings();
  // A resolve that needs a browser can stop and wait for the owner's click. The row must exist for that, so when the link
  // is not resolved yet the row is made first (status `metadata`) and finished after the page gives up its file.
  let earlyId: string | null = null;
  let earlyInfoHash: string | null = null;
  const needsResolve = !saved && (!!input.url || !!input.source);
  if (needsResolve) {
    // The row exists before the source answers: its stand-in is the key, and the page replaces it once it is known.
    const pageUrl = input.url?.trim() || `source:${input.source!.key}`;
    const already = await db.download.findFirst({
      where: { magnet: `${PAGE_PREFIX}${pageUrl}`, status: { in: [...HOST_ACTIVE_STATUSES] } },
    });
    if (already) {
      console.log(`[webdl] ${pageUrl} is already ${already.status} as "${already.name}" (${already.id}): returning that job`);
      return {
        id: already.id,
        name: already.name,
        status: already.status,
        savePath: already.savePath,
        tempPath: tempFileFor(s.downloadDir, already.id),
      };
    }
    earlyInfoHash = WEB_HASH_PREFIX + createHash("sha1").update(`${pageUrl}:${randomUUID()}`).digest("hex").slice(0, 40);
    const row = await db.download.create({
      data: {
        name: (input.name ?? "host page").slice(0, 120),
        magnet: `${PAGE_PREFIX}${pageUrl}`,
        infoHash: earlyInfoHash,
        torrentPath: null,
        status: "metadata",
        size: BigInt(0),
        downloaded: BigInt(0),
        progress: 0,
        savePath: "",
        files: JSON.stringify([]),
        error: null,
        note: "asking the host page for the file",
        tmdbId: input.tmdbId ?? null,
        mediaType: input.mediaType ?? null,
        season: input.season ?? null,
        completedAt: null,
        importedAt: null,
        createdBy: input.createdBy ?? null,
      },
    });
    earlyId = row.id;
    await mkdir(tempDirFor(s.downloadDir), { recursive: true });
  }

  /** How the page was passed, when a hand came in: the row says it in place of the plain challenge line. */
  let handoffNote: string | null = null;
  /** The source endpoint this row really asked (key masked), kept on the note so no browser is needed to see it. */
  let sourceNote: string | null = null;
  /** A saved click the row used on its own: the owner sees that the automatic path had his click. */
  let calibrationNote: string | null = null;

  /** The rest of the job once the stream is known: the title, the folder, the row and the queue. */
  const finish = async (): Promise<HostDownloadView> => {
    if (!saved) throw new WebdlError("Resolve the link first (the saved resolution expired).", 400, "no-resolution");

    const stream = saved.stream;
    if (stream.live && stream.kind !== "hls") throw new WebdlError("This is a live stream; live streams are not supported.", 400, "live");

    const { base } = await titleFor(input, stream, saved.title);
    const baseName = safePathSegment(base).slice(0, 120) || `host-${stream.host}`;
    const dir = path.join(s.downloadDir, baseName);
    const final = path.join(dir, `${baseName}.mkv`);
    const free = await freeBytes(s.downloadDir);
    if (free !== null && free < MIN_FREE_BYTES) {
      throw new WebdlError(`Not enough free disk space (${formatBytes(free)} free).`, 507, "storage");
    }
    // One job per page URL: starting the same page again returns the queued or running job.
    const already = earlyId
      ? null
      : await db.download.findFirst({
          where: { magnet: `${PAGE_PREFIX}${stream.pageUrl}`, status: { in: [...HOST_ACTIVE_STATUSES] } },
        });
    if (already) {
      console.log(`[webdl] ${stream.pageUrl} is already ${already.status} as "${already.name}" (${already.id}): returning that job`);
      return {
        id: already.id,
        name: already.name,
        status: already.status,
        savePath: already.savePath,
        tempPath: tempFileFor(s.downloadDir, already.id),
      };
    }

    await mkdir(dir, { recursive: true });
    await mkdir(tempDirFor(s.downloadDir), { recursive: true });

    // A fresh nonce per start: the same URL resolved twice must never overwrite the row of a finished download and its
    // history. The page check above already stops a second copy of a job that is still running.
    const infoHash = WEB_HASH_PREFIX + createHash("sha1").update(`${stream.url}:${randomUUID()}`).digest("hex").slice(0, 40);
    const files = JSON.stringify([{ index: 0, path: `${baseName}.mkv`, size: 0, progress: 0 }]);
    const data = {
      name: baseName,
      // Not a magnet: for host rows this column keeps the page URL so a resume can open it again (`webdl:<url>`).
      magnet: `${PAGE_PREFIX}${stream.pageUrl}`,
      torrentPath: null,
      status: "queued",
      size: BigInt(0),
      downloaded: BigInt(0),
      progress: 0,
      savePath: final,
      selectedFiles: null,
      files,
      error: null,
      note: joinNotes([sourceNote, calibrationNote, handoffNote, saved.note]),
      tmdbId: input.tmdbId ?? null,
      mediaType: input.mediaType ?? null,
      season: input.season ?? null,
      completedAt: null,
      importedAt: null,
    };
    const row = earlyId
      ? await db.download.update({
          where: { id: earlyId },
          data: {
            name: data.name,
            magnet: data.magnet,
            savePath: data.savePath,
            files: data.files,
            status: data.status,
            size: data.size,
            downloaded: data.downloaded,
            progress: 0,
            note: data.note,
            error: null,
          },
        })
      : await db.download.create({ data: { ...data, infoHash, createdBy: input.createdBy ?? null } });

    const temp = tempFileFor(s.downloadDir, row.id);
    await rm(temp, { force: true }).catch(() => {});
    await removeState(stateFileFor(temp));
    const started = enqueueJob({ id: row.id, stream, temp, final, name: baseName, limitBytes: input.limitBytes });
    return { id: row.id, name: baseName, status: started ? "downloading" : "queued", savePath: final, tempPath: temp };
  };

  if (needsResolve) {
    const jobId = earlyId!;
    // One holder for both handles: a callback assigns them, so the `finally` must see the same box.
    const ctx: {
      handle: HandoffHandle | null;
      live: CaptureSession | null;
      purpose: "challenge" | "extract";
      timedOut?: boolean;
      /** The page that last asked for a click: a saved click belongs to that page, not to whichever page finished last. */
      click?: { host: string; url: string } | null;
    } = { handle: null, live: null, purpose: "challenge" };
    const note = async (text: string, status?: string) => {
      await db.download
        .update({ where: { id: jobId }, data: status ? { note: text, status } : { note: text } })
        .catch(() => {});
    };
    /** The whole resolve: the source call, then the host page, in this row's own browser. */
    const runRow = (): void => {
      void (async () => {
      try {
        const onHandoff = (e: HandoffEvent) => {
            if (e.phase === "waiting") {
              ctx.purpose = e.purpose ?? "challenge";
              // The source API and the host page are the same row: the saved click is kept for the page that waited.
              ctx.click = { host: pageHost(e.url), url: e.url };
              if (!ctx.handle) {
                ctx.handle = openHandoff({
                  jobId,
                  host: pageHost(e.url),
                  pageUrl: e.url,
                  purpose: e.purpose ?? "challenge",
                  seconds: handoffSeconds(),
                  sendClick: (p) => ctx.live?.click(p),
                });
              }
              ctx.handle.offer();
              if (e.frame) ctx.handle.ready(e.frame);
              void note(handoffNotes.waiting(pageHost(e.url), e.secondsLeft), "waiting");
              // A click the owner already made on this host and page goes in by itself: the row says the saved click was
              // used, and he only has to click when that one does not open the page.
              void (async () => {
                const host = pageHost(e.url);
                // A source page keeps its point under `source`; a host page under its own domain. Try both, never a
                // third: the pattern still has to match this exact page and domain.
                const saved = await findCalibration({ host, url: e.url, purpose: "challenge" })
                  .catch(() => null)
                  .then((hit) => hit ?? findCalibration({ host: SOURCE_CALIBRATION_HOST, url: e.url, purpose: "challenge" }).catch(() => null));
                if (!saved) return;
                const view = ctx.handle?.view();
                if (!view || view.state !== "waiting") return;
                try {
                  clickHandoff(jobId, { x: saved.x, y: saved.y, width: saved.width, height: saved.height });
                  handoffNote = `used saved calibration for ${saved.domain}`;
                  await note(handoffNote, "waiting");
                } catch {
                  // The saved click did not land: the panel is still there and the owner can click by hand.
                }
              })();
            } else if (e.phase === "clicked") {
              ctx.handle?.clicked();
              void note("your click went into the browser: checking the page");
            } else if (e.phase === "rejected") {
              ctx.handle?.rejected(handoffNotes.rejected(e.reason));
              void note(handoffNotes.rejected(e.reason), "waiting");
            } else if (e.phase === "cleared") {
              ctx.handle?.cleared(e.seconds ?? 0);
              handoffNote = handoffNotes.cleared(e.seconds ?? 0);
              // The row is working again: the click cleared the page, so it is no longer waiting for the owner.
              void note(handoffNote, "metadata");
            } else if (e.phase === "timeout") {
              // The browser waited its whole time and nobody clicked: the row fails with that line, nothing hangs.
              ctx.timedOut = true;
              ctx.handle?.failed(handoffNotes.noClick(handoffSeconds()));
              void note(handoffNotes.noClick(handoffSeconds()));
            }
        };
        // One live session, one frame file and one waiting card for the whole row: the source call and the host page are
        // the same job to the owner, so a stalled source call opens the same card as a host page.
        const liveFrames = {
          frames: true as const,
          onFrame: (frame: { data: string; url: string }) => void writeLiveFrame(s.downloadDir, jobId, frame).catch(() => {}),
          onFrameError: (why: string) => console.log(`[webdl] ${jobId}: frame capture failed: ${why}`),
        };
        const shared = {
          handoffMs: handoffSeconds() * 1000,
          onHandoff,
          // The classification goes into the row at once: "challenge: waiting for cloudflare to clear itself (no
          // checkbox on the page)" while it waits, instead of one silent minute. Each automatic click attempt adds its
          // own line: the aim point, where the pointer really was, and what the page said was under it.
          onChallenge: (info: { note: string; aim?: ChallengeAim }) => {
            const sentence = aimSentence(info.aim);
            const aim = sentence ? `${info.aim?.n ? `attempt ${info.aim.n} — ` : ""}${sentence}` : null;
            if (aim) console.log(`[webdl] ${jobId}: ${aim}`);
            void note(joinNotes([`challenge: ${info.note}`, aim]) ?? `challenge: ${info.note}`);
          },
          session: (options: CaptureOptions) => (ctx.live = startCaptureSession(options)),
          // The source provider the row's key belongs to (omitted keeps PrimeSrc).
          provider: input.source?.provider,
        };
        const r = input.source
          ? await (async () => {
              // The source call runs in this row's own browser: it can pause, and the click goes into that page.
              const link = await linkFromSourceRow(input.source!.key, { ...shared, ...liveFrames }, input.source!.gosUrl);
              // One browser per row: the source browser is finished with, so it closes before the host page opens.
              ctx.live?.stop();
              ctx.live = null;
              // The row says which URL it really asked, with the key masked: no need to open a browser to find out.
              const endpoint = maskSourceUrl(
                !input.source!.provider || input.source!.provider === "primesrc"
                  ? primesrcLinkUrl(input.source!.key)
                  : link.link,
              );
              // The saved source click ran, and the source then answered: the page cleared. The row says both.
              if (link.calibrationUsed) calibrationNote = SOURCE_CLICK_CLEARED;
              // The row says which Cloudflare page the source showed, in plain words (`waiting for cloudflare to clear
              // itself (no checkbox on the page)`), and any legacy NopeCHA state the sidecar still reports: an addon used to be
              // silent. The endpoint stays on the line, with the key masked.
              const challengeLine =
                link.challenge && link.challenge.how !== "none" ? challengeSentence(link.challenge) : null;
              // Every source row names the addon: a missing one is the first thing to check when a challenge stalls.
              const addonLine = nopechaLine(link.nopecha);
              sourceNote =
                joinNotes([`source endpoint ${endpoint} answered a host page`, challengeLine, addonLine]) ??
                `source endpoint ${endpoint} answered a host page`;
              await note(joinNotes([sourceNote, calibrationNote, handoffNote]) ?? sourceNote);
              const res = await resolveHostUrl(link.link, {
                allowLocalHosts: input.allowLocalHosts,
                linkSession: link,
                ...shared,
                ...liveFrames,
              });
              return { stream: res.stream, capture: res.capture };
            })()
          : await resolveHostUrl(input.url!.trim(), { allowLocalHosts: input.allowLocalHosts, ...shared, ...liveFrames });
        saved = { at: Date.now(), stream: r.stream, title: r.capture.title, note: resolveNote(r) };
        // A click the owner made earlier on this host: the row says so, so he knows the automatic path used it.
        const usedSaved = r.stream.notes.find((n) => n.includes("used saved calibration"));
        if (usedSaved) calibrationNote = usedSaved;
        if (ctx.handle) {
          const point = ctx.handle.lastPoint();
          if (point) {
                // The click that worked is the next row's shortcut, kept for the purpose it was made for.
            // A click on the waiting row is the gate: it is saved as the challenge click for this host and pattern.
            const where = ctx.click ?? { host: pageHost(r.stream.pageUrl), url: r.stream.pageUrl };
            await saveCalibration({ host: where.host, url: where.url, purpose: "challenge", point }).catch((err) => {
              // A click that cleared the page is worth keeping: say why when it cannot be saved, never hide it.
              console.error(`[webdl] calibration not saved for ${r.stream.host}: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
          // The cleared note was already written by the hand-off event: do not repeat the same line twice.
        }
        await finish();
      } catch (e) {
        // The row says what really stopped it: the stage the browser named, or the challenge that timed out.
        // A browser the container killed for memory is never retried, and the row says why.
        const killed = ctx.timedOut ? null : killedBySignal(e);
        const base =
          ctx.timedOut
            ? handoffNotes.noClick(handoffSeconds())
            : e instanceof Error
              ? e.message
              : String(e);
        const retry = killed === "SIGKILL" ? " — not retried: the container killed the browser for memory, and one retry would need the same memory again" : "";
        // A challenge failure ends with the one thing the owner can do: open Calibrations. The real ending stays in front.
        const reason = rowErrorText(`${base}${retry}`);
        // A long stderr tail goes into the note, so nothing the sidecar said is dropped.
        const tail = ctx.timedOut ? null : stderrTailOf(e);
        await db.download
          .update({ where: { id: jobId }, data: { status: "error", error: reason, ...(tail ? { note: tail } : {}) } })
          .catch(() => {});
        console.log(`[webdl] handoff row ${jobId} failed: ${reason}`);
      } finally {
        ctx.handle?.close();
        // One browser per row: whatever happened above, this row holds no browser when it ends.
        ctx.live?.stop();
        ctx.live = null;
        // The row ended: the watch stops with it, and its two small files go.
        await rm(frameFileFor(s.downloadDir, jobId), { force: true }).catch(() => {});
        await rm(frameMetaFileFor(s.downloadDir, jobId), { force: true }).catch(() => {});
        releaseBrowser(jobId);
      }
      })();
    };
    const started = startRowBrowser(jobId, runRow);
    return {
      id: jobId,
      name: (input.name ?? "host page").slice(0, 120),
      // The row is real and already visible: `queued` while it waits for a free browser, else `metadata` until it answers.
      status: started ? "metadata" : "queued",
      savePath: "",
      tempPath: tempFileFor(s.downloadDir, jobId),
    };
  }
  return await finish();
}

/**
 * Put a job in line. A free slot starts it now; otherwise the row is `queued` and the log says where it sits. The runner
 * is kept so `pumpQueue` can start it when another job frees a slot.
 */
function enqueueJob(input: TransferJobInput): boolean {
  state.runners.set(input.id, () => startJob(input));
  const started = state.queue.add(input.id);
  if (!started) {
    void db.download.update({ where: { id: input.id }, data: { status: "queued" } }).catch(() => {});
    console.log(`[webdl] ${input.name}: queued as #${state.queue.position(input.id)} (limit ${state.queue.limitValue})`);
    return false;
  }
  startJob(input);
  return true;
}

/** Start the next waiting job(s) in creation order while slots are free. */
function pumpQueue(): void {
  for (;;) {
    if (state.queue.size >= state.queue.limitValue) return;
    const next = state.queue.next();
    if (!next) return;
    const run = state.runners.get(next);
    state.runners.delete(next);
    if (!run) {
      state.queue.finish(next);
      continue;
    }
    console.log(`[webdl] ${next}: starting from the queue (${state.queue.size}/${state.queue.limitValue} active)`);
    try {
      run();
    } catch (e) {
      console.error(`[webdl] could not start ${next}: ${errMsg(e)}`);
      state.queue.finish(next);
      void db.download.update({ where: { id: next }, data: { status: "error", error: `Could not start: ${errMsg(e)}` } }).catch(() => {});
    }
  }
}

/** Give a job its slot: mark the row running and hand it to the right transfer. */
function startJob(input: TransferJobInput): void {
  const { id, name, stream } = input;
  void db.download.update({ where: { id }, data: { status: "downloading", error: null } }).catch(() => {});
  console.log(`[webdl] ${name}: starting (${state.queue.size}/${state.queue.limitValue} transfer(s) active)`);
  // HLS VOD: every segment through the durable transfer. Anything else (mp4, mpd) is one HTTP file.
  // A live playlist keeps the FFmpeg copy: it has no end, so there are no segments to list and no resume.
  if (stream.kind === "hls" && !stream.live) runHlsJob(input);
  else if (stream.kind === "hls") {
    console.log(`[webdl] ${name}: live playlist, so FFmpeg copies it (no segments, no resume)`);
    runFfmpegJob(input);
  } else runTransfer(input);
}

interface TransferJobInput {
  id: string;
  stream: ResolvedStream;
  temp: string;
  final: string;
  name: string;
  limitBytes?: number;
  /** State from a run before the restart: segments continue from their files. */
  resume?: TransferState;
}

/** HLS VOD: the media playlist through downloadHls — segments, state file, join, remux. */
function runHlsJob(input: TransferJobInput): void {
  const { id, stream, temp, final, name } = input;
  const abort = new AbortController();
  const job: Job = { id, abort, temp, final, lastPersist: 0 };
  state.jobs.set(id, job);

  const persist = async (patch: Record<string, unknown>) => {
    job.lastPersist = Date.now();
    await db.download.update({ where: { id }, data: patch }).catch(() => {});
  };

  void (async () => {
    try {
      const result = await downloadHls({
        url: stream.url,
        headers: stream.headers,
        temp,
        final,
        pageUrl: stream.pageUrl,
        resume: input.resume,
        signal: abort.signal,
        onProgress: ({ bytes, done, total }) => {
          noteProgress(id, bytes);
          if (Date.now() - job.lastPersist < PROGRESS_EVERY) return;
          void persist({ downloaded: BigInt(bytes), progress: total ? Math.min(0.999, done / total) : 0 });
        },
      });
      for (const req of result.requests) {
        console.log(`[webdl] GET ${req.url} -> ${req.status}${req.range ? ` (${req.range})` : ""}, wrote ${req.wrote} byte(s)`);
      }
      console.log(
        `[webdl] ${name}: ${result.bytes} byte(s) in ${result.segments} HLS segment(s)` +
          `${result.audioSegments ? ` + ${result.audioSegments} audio segment(s)` : ""}, joined in playlist order, ` +
          `remux: ${result.remuxed ? "ok" : "failed, the joined file was kept"}`,
      );
      for (const note of result.notes) console.log(`[webdl] ${name}: ${note}`);
      if (job.stopping) return;
      // The row describes the file on disk: a remuxed MKV is smaller than the joined MPEG-TS.
      const size = (await stat(final)).size;
      await persist({
        status: "completed",
        progress: 1,
        size: BigInt(size),
        downloaded: BigInt(size),
        files: JSON.stringify([{ index: 0, path: path.basename(final), size, progress: 1 }]),
        completedAt: new Date(),
        error: null,
      });
      await importDownload(id);
      await db.download.update({ where: { id }, data: { status: "imported", importedAt: new Date() } }).catch(() => {});
    } catch (e) {
      await rm(temp, { force: true }).catch(() => {});
      await removeState(stateFileFor(temp));
      if (job.stopping === "paused") {
        await persist({ status: "paused", error: null, downloaded: BigInt(0), progress: 0, size: BigInt(0) });
        return;
      }
      if (job.stopping === "cancelled") return;
      await removeState(stateFileFor(temp));
      await persist({ status: "error", error: errMsg(e), downloaded: BigInt(0), progress: 0 });
    } finally {
      releaseJob(id);
    }
  })();
}

function runTransfer(input: TransferJobInput): void {
  const { id, stream, temp, final, name } = input;
  const abort = new AbortController();
  const job: Job = { id, abort, temp, final, lastPersist: 0 };
  state.jobs.set(id, job);

  const persist = async (patch: Record<string, unknown>) => {
    job.lastPersist = Date.now();
    await db.download.update({ where: { id }, data: patch }).catch(() => {});
  };

  void (async () => {
    const attempt = (url: string, headers: Record<string, string>, resume?: TransferState) =>
      downloadFile({
        url,
        headers,
        temp,
        final,
        pageUrl: stream.pageUrl,
        resume,
        signal: abort.signal,
        limitBytes: input.limitBytes,
        onProgress: ({ bytes, total }) => {
          noteProgress(id, bytes);
          if (Date.now() - job.lastPersist < PROGRESS_EVERY) return;
          const progress = total ? Math.min(0.999, bytes / total) : 0;
          void persist({ downloaded: BigInt(bytes), size: total ? BigInt(total) : BigInt(0), progress });
        },
      });
    try {
      let result;
      try {
        result = await attempt(stream.url, stream.headers, input.resume);
      } catch (e) {
        if (!(e instanceof WebdlError) || e.code !== "expired-url" || !stream.pageUrl || job.stopping) throw e;
        console.log(`[webdl] ${name}: the stored media link expired (${errMsg(e)}) - resolving ${stream.pageUrl} once more`);
        const again = await resolveHostUrl(stream.pageUrl);
        const fresh = again.stream;
        const note = resolveNote(again);
        if (note) void persist({ note });
        const stored = (await readState(stateFileFor(temp))) ?? input.resume;
        // Keep the segment offsets, but hand over the fresh signed URL: the state's own URL is the expired one.
        const latest = stored ? { ...stored, url: fresh.url, headers: redactedHeaders(fresh.headers) } : undefined;
        result = await attempt(fresh.url, fresh.headers, latest);
      }
      for (const req of result.requests) {
        console.log(`[webdl] GET ${req.url} -> ${req.status}${req.range ? ` (${req.range})` : ""}, wrote ${req.wrote} byte(s)`);
      }
      console.log(
        `[webdl] ${name}: ${result.bytes} byte(s)${result.total === null ? "" : ` of ${result.total}`}, ` +
          `${result.requests.length} request(s) on ${result.connections} connection(s), ` +
          `probe ${result.probe ? `${result.probe.source}/${result.probe.container}${result.probe.codec ? `/${result.probe.codec}` : ""}` : "off"}`,
      );
      for (const note of result.notes) console.log(`[webdl] ${name}: ${note}`);
      if (job.stopping) return;
      await persist({
        status: "completed",
        progress: 1,
        size: BigInt(result.bytes),
        downloaded: BigInt(result.bytes),
        files: JSON.stringify([{ index: 0, path: path.basename(final), size: result.bytes, progress: 1 }]),
        completedAt: new Date(),
        error: null,
      });
      await importDownload(id);
      await db.download.update({ where: { id }, data: { status: "imported", importedAt: new Date() } }).catch(() => {});
    } catch (e) {
      await rm(temp, { force: true }).catch(() => {});
      if (job.stopping === "paused") {
        await persist({ status: "paused", error: null, downloaded: BigInt(0), progress: 0, size: BigInt(0) });
        return;
      }
      if (job.stopping === "cancelled") return;
      await removeState(stateFileFor(temp));
      await persist({ status: "error", error: errMsg(e), downloaded: BigInt(0), progress: 0 });
    } finally {
      releaseJob(id);
    }
  })();
}

/** HLS: FFmpeg copies the playlist into the temp file. No range resume and no Content-Length check on this path. */
function runFfmpegJob(input: TransferJobInput): void {
  const { id, stream, temp, final, name } = input;
  const args = ["-y", "-nostdin", "-loglevel", "error", "-progress", "pipe:1"];
  const ua = stream.headers["User-Agent"] ?? stream.headers["user-agent"];
  const block = ffmpegHeaderBlock(stream.headers);
  if (ua) args.push("-user_agent", ua);
  if (block) args.push("-headers", block);
  args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
  args.push("-i", stream.url, "-c", "copy", "-f", "matroska", temp);

  const proc = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  const job: Job = { id, proc, temp, final, lastPersist: 0, stderr: "", durationSec: stream.durationSec };
  state.jobs.set(id, job);
  const persist = async (patch: Record<string, unknown>) => {
    job.lastPersist = Date.now();
    await db.download.update({ where: { id }, data: patch }).catch(() => {});
  };

  let buffer = "";
  proc.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    let seconds: number | null = null;
    for (const line of lines) {
      const m = /^out_time_us=(\d+)/.exec(line.trim()) ?? /^out_time_ms=(\d+)/.exec(line.trim());
      if (m) seconds = Number(m[1]) / 1_000_000;
    }
    if (seconds === null || !job.durationSec) return;
    if (Date.now() - job.lastPersist < PROGRESS_EVERY) return;
    void persist({ progress: Math.max(0, Math.min(0.999, seconds / job.durationSec)) });
  });
  proc.stderr.on("data", (chunk: Buffer) => {
    job.stderr = ((job.stderr ?? "") + chunk.toString("utf8")).slice(-2000);
  });
  proc.once("error", (e: NodeJS.ErrnoException) => {
    releaseJob(id);
    const msg = e.code === "ENOENT" ? "ffmpeg is not installed" : e.message;
    void persist({ status: "error", error: msg });
  });
  proc.once("close", (code) => {
    releaseJob(id);
    void (async () => {
      if (job.stopping === "cancelled") return;
      if (job.stopping === "paused") {
        await rm(temp, { force: true }).catch(() => {});
        await persist({ status: "paused", error: null, progress: 0 });
        return;
      }
      if (code !== 0) {
        await rm(temp, { force: true }).catch(() => {});
        const tail = (job.stderr ?? "").trim().split("\n").slice(-2).join(" ");
        await persist({ status: "error", error: `ffmpeg exited with code ${code}: ${tail || "no output"}` });
        return;
      }
      try {
        await rename(temp, final);
        const size = (await stat(final)).size;
        await persist({
          status: "completed",
          progress: 1,
          size: BigInt(size),
          downloaded: BigInt(size),
          files: JSON.stringify([{ index: 0, path: path.basename(final), size, progress: 1 }]),
          completedAt: new Date(),
          error: null,
        });
        await importDownload(id);
        await db.download.update({ where: { id }, data: { status: "imported", importedAt: new Date() } }).catch(() => {});
      } catch (e) {
        await persist({ status: "error", error: `Saved the file but the import failed: ${errMsg(e)}` });
      }
    })();
  });
  console.log(`[webdl] ${name}: HLS copy with FFmpeg (no resume on this path)`);
}

/** Pause = stop the transfer (or leave the queue) and delete the partial files. A resume resolves the page again. */
export async function pauseHostDownload(id: string): Promise<void> {
  if (state.queue.waitingIds.includes(id) || state.browsers.waitingIds.includes(id)) {
    state.queue.remove(id);
    state.browsers.remove(id);
    state.runners.delete(id);
    state.browserRunners.delete(id);
    const s = await getSettings();
    await removeJobTemp({ temp: tempFileFor(s.downloadDir, id) }).catch(() => {});
    await db.download.update({ where: { id }, data: { status: "paused", error: null } }).catch(() => {});
    console.log(`[webdl] ${id}: left the queue; its temp files are gone`);
    return;
  }
  const job = state.jobs.get(id);
  if (job) {
    job.stopping = "paused";
    if (job.abort) job.abort.abort();
    else job.proc?.kill("SIGKILL");
    return;
  }
  const row = await db.download.findUnique({ where: { id } });
  if (!row) throw new WebdlError("Download not found", 404);
  if (["downloading", "queued", "metadata", "waiting", "interrupted"].includes(row.status)) {
    await db.download.update({ where: { id }, data: { status: "paused" } });
  }
}

/** Resume = use the cached stream for the page when it is still fresh, else resolve the page again, then start over. */
export async function resumeHostDownload(id: string): Promise<void> {
  await refreshWebdlSettings();
  const row = await db.download.findUnique({ where: { id } });
  if (!row) throw new WebdlError("Download not found", 404);
  if (state.queue.has(id)) return;
  if (row.status === "completed" || row.status === "imported") throw new WebdlError("The download is already complete", 409);
  const pageUrl = row.magnet?.startsWith(PAGE_PREFIX) ? row.magnet.slice(PAGE_PREFIX.length) : null;
  if (!pageUrl) throw new WebdlError("This download has no saved source page; add the link again.", 409, "no-source");
  await db.download.update({ where: { id }, data: { status: "metadata", error: null, progress: 0, downloaded: BigInt(0) } });
  try {
    const s = await getSettings();
    await mkdir(tempDirFor(s.downloadDir), { recursive: true });
    const temp = tempFileFor(s.downloadDir, id);
    const saved = await readState(stateFileFor(temp));
    // An MP4 with a state file resumes on its stored signed URL; the page is resolved only when that link has expired.
    const stream = saved && saved.kind !== "hls" ? stateStream(saved) : cachedStream(pageUrl) ?? (await resolveHostUrl(pageUrl)).stream;
    if (stream.live && stream.kind !== "hls") throw new WebdlError("This is a live stream; live streams are not supported.", 400, "live");
    if (!saved) await rm(temp, { force: true }).catch(() => {});
    const started = enqueueJob({ id, stream, temp, final: row.savePath, name: row.name, resume: saved ?? undefined });
    await db.download.update({ where: { id }, data: { status: started ? "downloading" : "queued" } });
  } catch (e) {
    await db.download.update({ where: { id }, data: { status: "error", error: errMsg(e) } }).catch(() => {});
    throw e;
  }
}

export async function cancelHostDownload(id: string, opts: { deleteFiles: boolean }): Promise<void> {
  state.queue.remove(id);
  state.runners.delete(id);
  state.browsers.remove(id);
  state.browserRunners.delete(id);
  pumpBrowsers();
  const job = state.jobs.get(id);
  if (job) {
    job.stopping = "cancelled";
    if (job.abort) job.abort.abort();
    else job.proc?.kill("SIGKILL");
    state.jobs.delete(id);
  }
  const row = await db.download.findUnique({ where: { id } });
  if (!row) return;
  const s = await getSettings();
  const temp = tempFileFor(s.downloadDir, id);
  // A cancelled job leaves nothing behind: temp file, segments and state always go; the final file only on request.
  // The aborted transfer can still write its state file a moment after the abort, so sweep the folder until it stays clean.
  for (let i = 0; i < 6; i++) {
    await removeJobTemp({ temp }).catch(() => {});
    if (i === 2) await new Promise((r) => setTimeout(r, 150));
    if (!(await hasJobFiles({ temp }))) break;
  }
  if (opts.deleteFiles) {
    await rm(row.savePath, { force: true }).catch(() => {});
    await rm(`${row.savePath}.part`, { force: true }).catch(() => {});
    await db.mediaFile.updateMany({ where: { path: row.savePath }, data: { status: "missing" } }).catch(() => {});
  }
  await db.download.delete({ where: { id } }).catch(() => {});
  state.speeds.delete(id);
  console.log(`[webdl] ${row.name}: cancelled, temp files and state removed`);
  pumpQueue();
}

/**
 * Startup: pick up every host download that was in flight when the process stopped. Each one keeps its segment files and
 * continues from their sizes; only the cookies are fetched again (the state file holds header names, not cookie values).
 */
export async function resumeHostDownloads(): Promise<string[]> {
  const s = await getSettings();
  const tempDir = tempDirFor(s.downloadDir);
  const allStates = await listStates(tempDir);
  const states = allStates.filter((st) => st.status === "running" && (st.total > 0 || st.segments.some((n) => n > 0)));
  // Sweep before resuming: an orphan state goes, and a row left active with nothing to continue becomes `interrupted`
  // so the panel can resume or cancel it. Rows with a state file stay resumable.
  const rows = await db.download.findMany({ where: { infoHash: { startsWith: WEB_HASH_PREFIX } }, select: { id: true, status: true, name: true } });
  const plan = planSweep({ rows, states: allStates.map((st) => ({ jobId: st.jobId, temp: st.temp })) });
  for (const temp of [...plan.orphanStates, ...plan.staleStates]) {
    await removeJobTemp({ temp }).catch(() => {});
    console.log(`[webdl] removed a stale state and its segments: ${temp}`);
  }
  for (const id of plan.interrupt) {
    const row = rows.find((r) => r.id === id);
    await db.download.update({ where: { id }, data: { status: "interrupted" } }).catch(() => {});
    console.log(`[webdl] ${row?.name ?? id}: marked interrupted (no transfer, no state file)`);
  }
  const resumed: string[] = [];
  for (const st of states) {
    const row = await db.download.findUnique({ where: { id: st.jobId } }).catch(() => null);
    if (!row) {
      await removeState(stateFileFor(st.temp));
      continue;
    }
    if (state.jobs.has(st.jobId) || state.jobs.size >= maxJobs()) continue;
    const pageUrl = st.pageUrl ?? (row.magnet?.startsWith(PAGE_PREFIX) ? row.magnet.slice(PAGE_PREFIX.length) : undefined);
    try {
      // The state file has the signed URL: try it first, and resolve the page only if the link has expired.
      const stream: ResolvedStream | undefined = st.kind === "hls" ? (pageUrl ? (await resolveHostUrl(pageUrl)).stream : undefined) : stateStream(st);
      if (!stream || stream.live) continue;
      await db.download.update({ where: { id: row.id }, data: { status: "downloading", error: null } });
      if (st.kind === "hls" || stream.kind === "hls") {
        const done = st.segments.filter((n) => n > 0).length;
        console.log(`[webdl] resuming ${row.name} (${st.jobId}) from ${done} of ${st.segments.length} HLS segment(s)`);
        runHlsJob({ id: row.id, stream, temp: st.temp, final: row.savePath, name: row.name, resume: st });
      } else {
        console.log(`[webdl] resuming ${row.name} (${st.jobId}) from ${st.segments.reduce((a, b) => a + b, 0)} byte(s)`);
        runTransfer({ id: row.id, stream, temp: st.temp, final: row.savePath, name: row.name, resume: st });
      }
      resumed.push(row.id);
    } catch (e) {
      await db.download.update({ where: { id: row.id }, data: { status: "error", error: `resume failed: ${errMsg(e)}` } }).catch(() => {});
      await removeState(stateFileFor(st.temp));
      console.error(`[webdl] could not resume ${row.name}: ${errMsg(e)}`);
    }
  }
  return resumed;
}

/** Find a running host job for the id (used by the admin API to answer "is it still going?"). */
export const isHostJobRunning = (id: string): boolean => state.jobs.has(id);

/** Stop every host job (process shutdown). */
export async function shutdownHostDownloads(): Promise<void> {
  for (const job of state.jobs.values()) {
    job.stopping = "paused";
    if (job.abort) job.abort.abort();
    else job.proc?.kill("SIGKILL");
  }
  state.jobs.clear();
}
