/**
 * One resolution: watch URL -> browser capture -> adapter pick -> (HLS) master + best variant.
 * Pure-ish: the browser is injectable so the pipeline can be exercised with a saved capture.
 */
import { findAdapter, adapterIds, noAdapterReason } from "./hosts";
import { voeDlAttempt } from "./hosts/voe-dl";
import { getClearance } from "./clearance";
import { calibrationPurposeFor, findCalibration, markCalibrationUsed, type SavedCalibration } from "./calibration";
import { capturePage, type CaptureOptions, type CaptureResult, type CaptureSession, type HandoffEvent } from "./engine";
import { fetchPlaylist, isLivePlaylist, isMasterPlaylist, isMediaPlaylist, parseMasterPlaylist, playlistDuration } from "./media";
import { WebdlError, challengeSentence, type HostAdapter, type ResolvedStream } from "./types";
import { genericMissSentence, genericPick } from "./generic";
import {
  fmtAge,
  getEntry,
  keys,
  putEntry,
  removeEntry,
  ttlFor,
  type CacheStore,
  type CachedLink,
} from "./cache";
import { defaultStore } from "./cache";

export interface ResolveOptions {
  timeoutMs?: number;
  /** Tests pass a fake fetch for the playlist steps. */
  fetchImpl?: typeof fetch;
  /** Tests / the CLI pass a fake capture. */
  capture?: (pageUrl: string, adapter: HostAdapter) => Promise<CaptureResult>;
  /** Tests pass a memory store; production uses the WebCache table. */
  store?: CacheStore;
  /** Cookies and UA of the browser page that answered the source link call; they join the stored headers. */
  linkSession?: { cookies?: string; userAgent?: string };
  /**
   * TEST ONLY: accept a URL on 127.0.0.1/localhost, for the in-repo fixture host. Production never sets it, so a local or
   * private address is still refused everywhere a real job runs.
   */
  allowLocalHosts?: boolean;
  /**
   * A live capture session instead of a one-shot capture, so a handoff can send the owner's click into the page that is
   * already open. The caller keeps the handle and feeds `handoffMs`/`onHandoff` through this factory.
   */
  session?: (opts: CaptureOptions) => CaptureSession;
  /** Pause a stuck page and wait for the owner's click (0 = off). */
  handoffMs?: number;
  /** The handoff changed phase. */
  onHandoff?: (event: HandoffEvent) => void;
  /** The page was classified: a row says which Cloudflare page it met while it waits. */
  onChallenge?: (info: { kind: import("./types").ChallengeInfo["kind"]; note: string }) => void;
  /**
   * Watch the browser while it works: about two small JPEG frames a second, from the source call to the host page. A real
   * row writes the newest one over one file, so the owner sees the browser pick the host, not only a stuck challenge.
   */
  frames?: boolean;
  onFrame?: (frame: { data: string; url: string }) => void;
  onFrameError?: (reason: string) => void;
}

export interface ResolveResult {
  stream: ResolvedStream;
  capture: CaptureResult;
}

const PRIVATE_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|\[?::1\]?$)/i;
const PRIVATE_172 = /^172\.(1[6-9]|2\d|3[01])\./;

/** Only http(s) URLs on public hosts: the downloader must never be told to read a file or a LAN address. */
export function assertPublicUrl(raw: string, opts: { allowLocalHosts?: boolean } = {}): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new WebdlError("That is not a valid URL.", 400);
  }
  if (!/^https?:$/.test(u.protocol)) throw new WebdlError("Only http and https links are supported.", 400);
  if (!opts.allowLocalHosts && (PRIVATE_HOST.test(u.hostname) || PRIVATE_172.test(u.hostname))) {
    throw new WebdlError("Local and private network addresses are not allowed.", 400);
  }
  return u;
}

/**
 * One rule for the host name of a saved click: the page's host name, and an older row saved under the adapter id still
 * matches. The pattern decides the page, the purpose decides the use, and the newest matching row wins.
 */
export async function savedClickFor(
  adapter: { id: string },
  pageUrl: string,
): Promise<SavedCalibration | null> {
  const host = pageHostName(pageUrl);
  for (const purpose of ["challenge", "extract"] as const) {
    for (const name of host === adapter.id ? [host] : [host, adapter.id]) {
      const hit = await findCalibration({ host: name, url: pageUrl, purpose });
      if (hit) return hit;
    }
  }
  return null;
}

/** The host name of a page, or the raw text when it is not a URL. */
function pageHostName(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname;
  } catch {
    return pageUrl;
  }
}

export async function resolveHostUrl(rawUrl: string, opts: ResolveOptions = {}): Promise<ResolveResult> {
  const local = { allowLocalHosts: opts.allowLocalHosts };
  const url = assertPublicUrl(rawUrl.trim(), local);
  const adapter = findAdapter(url);
  // No adapter for this host: the generic engine reads the session the browser plays and finds the stream itself. A host
  // the owner has never used needs no new code.
  if (!adapter) {
    console.log(`[webdl] ${noAdapterReason(url.hostname)}: the generic engine takes it`);
    return resolveGeneric(url, opts);
  }
  let pageUrl = assertPublicUrl(adapter.pageUrl(url), local).toString();
  const domainNotes: string[] = [];

  // Hosts whose mirrors rotate (DoodStream) pick a live domain first. The browser then opens that page, not the pasted
  // host; a dead domain must never reach the capture step with a useless URL.
  if (adapter.resolvePageUrl) {
    const step = await adapter.resolvePageUrl(url, { fetchImpl: opts.fetchImpl });
    if (step) {
      pageUrl = assertPublicUrl(step.pageUrl, local).toString();
      domainNotes.push(...step.notes);
    } else {
      domainNotes.push(`${adapter.label}: no live domain answered; kept ${new URL(pageUrl).hostname}`);
    }
  }

  const store = opts.store ?? defaultStore();
  const linkKey = keys.link(pageUrl);
  // A cached link means no browser at all. It is only served when the host still answers it and the size still matches.
  const hit = await getEntry<CachedLink>(linkKey, store);
  if (hit) {
    const probe = await probeLink(hit.value.stream, opts.fetchImpl);
    if (probe.dead) {
      await removeEntry(linkKey, store);
      console.log(`[webdl] host link cache hit (${fmtAge(hit.ageMs)}) but the host answered HTTP ${probe.status}: resolving`);
    } else if (hit.value.total > 0 && probe.total !== null && probe.total !== hit.value.total) {
      await removeEntry(linkKey, store);
      console.log(
        `[webdl] host link cache hit (${fmtAge(hit.ageMs)}) but the total changed (${hit.value.total} -> ${probe.total}): resolving`,
      );
    } else {
      console.log(`[webdl] host link cache hit (${fmtAge(hit.ageMs)}): no browser started`);
      // A row written by an older build can miss a field: give it the defaults the view code expects.
      const stream: ResolvedStream = { ...hit.value.stream, variants: hit.value.stream.variants ?? [], notes: hit.value.stream.notes ?? [] };
      return { stream, capture: cachedCapture(pageUrl, stream) };
    }
  } else {
    console.log("[webdl] host link cache miss: resolving");
  }

  // The saved cf_clearance pair (Settings or env) goes into the host page too: it saves the whole challenge round trip.
  const clearance = opts.capture ? null : await getClearance();
  // A handoff needs a session that stays open: the same page takes the click and then gives the media request.
  const runCapture = async (extra: Partial<CaptureOptions> = {}): Promise<CaptureResult> => {
    const options: CaptureOptions = {
      pageUrl,
      host: adapter.id,
      timeoutMs: opts.timeoutMs,
      clickText: adapter.clickText,
      settleMs: adapter.settleMs,
      cookies: clearance?.cookie,
      userAgent: clearance?.userAgent,
      handoffMs: opts.handoffMs ?? 0,
      onHandoff: opts.onHandoff,
      onChallenge: opts.onChallenge,
      // The row is watched while the browser picks the host, not only once a challenge is stuck.
      frames: opts.frames ?? false,
      onFrame: opts.onFrame,
      onFrameError: opts.onFrameError,
      ...extra,
    };
    const session = opts.session?.(options);
    return session ? session.result : capturePage(options);
  };
  // The owner's saved click for this host and page. The sidecar puts it down only where the page needs a click (a
  // challenge up, or no player and no challenge), so a healthy page ignores it, and a page he cleared by hand opens
  // straight away on the next row instead of waiting again.
  const savedClick = opts.capture ? null : await savedClickFor(adapter, pageUrl);
  let capture: CaptureResult = opts.capture
    ? await opts.capture(pageUrl, adapter)
    : await runCapture(savedClick ? { calibration: { x: savedClick.x, y: savedClick.y, purpose: "challenge" } } : {});

  const pickOf = (c: CaptureResult) =>
    adapter.pick({
      pageUrl,
      finalUrl: c.finalUrl || pageUrl,
      html: c.html,
      title: c.title,
      requests: c.requests,
      userAgent: c.userAgent,
      cookies: c.cookies,
      challenge: c.challenge,
    });

  // The challenge result goes into the job detail and the log: a person should not need the log to know what happened.
  let challengeLine = capture.challengeInfo ? challengeSentence(capture.challengeInfo) : null;
  if (challengeLine && capture.challengeInfo?.how !== "none") console.log(`[webdl] ${adapter.label}: ${challengeLine}`);

  let stream = pickOf(capture);

  // Voe's player changes and breaks frozen decoders, so the vendored voe-dl (pinned at image build) is asked first: it
  // prints the direct link without a page capture. A missing install, a timeout or a bad answer is only a note; the page
  // decoder above stays the fallback, word for word as before.
  let voeDlNote: string | null = null;
  if (adapter.id === "voe" && !opts.capture) {
    const attempt = await voeDlAttempt(pageUrl);
    voeDlNote = attempt.note;
    if (attempt.link) {
      const kind = attempt.link.kind;
      stream = {
        host: "voe",
        pageUrl,
        kind,
        url: attempt.link.url,
        ...(kind === "hls" ? { masterUrl: attempt.link.url } : {}),
        variants: [],
        headers: {
          Referer: pageUrl,
          Origin: new URL(pageUrl).origin,
          ...(capture.userAgent ? { "User-Agent": capture.userAgent } : {}),
          ...(capture.cookies ? { Cookie: capture.cookies } : {}),
        },
        notes: [attempt.note],
      };
      console.log(`[webdl] Voe: ${attempt.note}`);
    } else {
      console.log(`[webdl] Voe: ${attempt.note}; the page decoder is used next`);
    }
  }

  // The automatic attempt failed. A click the owner saved for this host and page runs next, in a fresh browser: the
  // challenge stayed up (purpose `challenge`) or the player asked for no video file (purpose `extract`). A saved click is
  // never used when the automatic attempt worked.
  let calibrationNote: string | null = null;
  // The owner's saved click ran inside the first attempt and opened the page: the row says so.
  if (capture.calibrationUsed) {
    calibrationNote = `used saved calibration for ${new URL(pageUrl).hostname}`;
    if (savedClick) await markCalibrationUsed(savedClick.id).catch(() => {});
  }
  const calibrationPurpose = calibrationPurposeFor({ found: !!stream, challenge: capture.challenge });
  if (!opts.capture && calibrationPurpose && !capture.calibrationUsed) {
    const purpose = calibrationPurpose;
    const saved =
      (await findCalibration({ host: pageHostName(pageUrl), url: pageUrl, purpose })) ??
      (await findCalibration({ host: adapter.id, url: pageUrl, purpose }));
    if (saved) {
      console.log(`[webdl] ${adapter.label}: automatic attempt failed, using the saved ${purpose} calibration for ${saved.domain}`);
      const again = await runCapture({ calibration: { x: saved.x, y: saved.y, purpose } });
      if (again.calibrationUsed) {
        // A real use: the sidecar applied the saved click in a live browser.
        await markCalibrationUsed(saved.id);
        capture = again;
        stream = pickOf(again);
        challengeLine = capture.challengeInfo ? challengeSentence(capture.challengeInfo) : null;
        calibrationNote = `used saved calibration for ${saved.domain}`;
      }
    }
  }

  // An adapter that picked nothing is not the end: the generic engine reads the same session, and then one session of its
  // own that plays longer. The adapters stay the fast path; this is the fallback under them.
  let genericNote: string | null = null;
  if (!stream) {
    const fromCapture = await genericPick(
      { requests: capture.requests, html: capture.html, finalUrl: capture.finalUrl, pageUrl, userAgent: capture.userAgent, cookies: capture.cookies },
      { fetchImpl: opts.fetchImpl, host: adapter.id },
    );
    if (fromCapture) {
      stream = fromCapture.stream;
      genericNote = fromCapture.sentence;
      console.log(`[webdl] ${adapter.label}: its own pick failed, the generic engine said: ${genericNote}`);
    } else if (!opts.capture) {
      const again = await runCapture({ generic: true, playMs: GENERIC_PLAY_MS, settleMs: Math.max(adapter.settleMs ?? 0, 4000) });
      const second = await genericPick(
        { requests: again.requests, html: again.html, finalUrl: again.finalUrl, pageUrl, userAgent: again.userAgent, cookies: again.cookies },
        { fetchImpl: opts.fetchImpl, host: adapter.id },
      );
      if (second) {
        capture = again;
        stream = second.stream;
        genericNote = second.sentence;
        challengeLine = capture.challengeInfo ? challengeSentence(capture.challengeInfo) : challengeLine;
        console.log(`[webdl] ${adapter.label}: the generic engine found the stream on a longer session: ${genericNote}`);
      } else {
        genericNote = genericMissSentence(again.requests, again.finalUrl || pageUrl);
      }
    }
  }

  if (!stream) {
    const media = capture.requests.filter((r) => /\.(m3u8|mpd|mp4)(\?|$)/i.test(r.url)).length;
    const why =
      capture.challenge === "unsolved"
        ? "the challenge page was never passed (the turnstile did not accept the click)"
        : capture.challenge === "solved"
          ? "the challenge was passed but the player never asked for a stream"
          : "the page produced no stream";
    throw new WebdlError(
      `${adapter.label}: ${why}. ${media} media request(s) were seen on ${capture.finalUrl || pageUrl}. ` +
        `${genericNote ? `${genericNote}. ` : ""}` +
        `This usually means the host changed its player, the link is dead, or the cloud IP is blocked.`,
      502,
      "no-stream",
    );
  }

  // A voe-dl that gave no link is said in the row too: a Voe link from the page decoder must show what was tried first.
  if (voeDlNote && !stream.notes.includes(voeDlNote)) stream.notes.unshift(voeDlNote);
  if (genericNote) stream.notes.unshift(genericNote);
  if (calibrationNote) stream.notes.unshift(calibrationNote);
  if (challengeLine && capture.challengeInfo?.how !== "none") stream.notes.unshift(challengeLine);
  // A page that went away mid-run: the row says it was reopened or relaunched, never that nothing happened.
  if (capture.recovery) stream.notes.unshift(capture.recovery);
  stream.notes.unshift(...domainNotes);
  // The host checks the session that asked for the link: its cookies and UA go into the replay headers.
  if (opts.linkSession) {
    const { cookies, userAgent } = opts.linkSession;
    if (cookies) stream.headers.Cookie = [stream.headers.Cookie, cookies].filter(Boolean).join("; ");
    if (userAgent && !stream.headers["User-Agent"]) stream.headers["User-Agent"] = userAgent;
  }
  assertPublicUrl(stream.url, local);
  if (stream.kind === "hls" && stream.masterUrl) await expandHls(stream, opts.fetchImpl);
  if (stream.kind === "hls" && stream.durationSec === undefined) await readMediaPlaylist(stream, stream.url, opts.fetchImpl);
  // Keep the link for the next five minutes. A live stream is never kept: its URL dies with the stream.
  if (!stream.live) {
    const total = await probeLink(stream, opts.fetchImpl);
    await putEntry(linkKey, { stream, total: total.total ?? 0 } satisfies CachedLink, ttlFor("link"), store);
  }
  return { stream, capture };
}

/** How long the generic engine lets the page play before it stops recording, in ms. */
export const GENERIC_PLAY_MS = 8000;

/**
 * The generic engine's own resolution: no adapter for this host, so the browser plays the page the way a person would and
 * the session itself says which stream it asked for. Everything after the pick (headers, probe, cache) is the same as an
 * adapter's, so both paths end at the same place.
 */
async function resolveGeneric(url: URL, opts: ResolveOptions): Promise<ResolveResult> {
  const pageUrl = url.toString();
  const host = url.hostname;
  const store = opts.store ?? defaultStore();
  const linkKey = keys.link(pageUrl);

  const hit = await getEntry<CachedLink>(linkKey, store);
  if (hit) {
    const probe = await probeLink(hit.value.stream, opts.fetchImpl);
    if (!probe.dead && (hit.value.total <= 0 || probe.total === null || probe.total === hit.value.total)) {
      console.log(`[webdl] generic link cache hit (${fmtAge(hit.ageMs)}): no browser started`);
      return {
        stream: { ...hit.value.stream, variants: hit.value.stream.variants ?? [], notes: hit.value.stream.notes ?? [] },
        capture: cachedCapture(pageUrl, hit.value.stream),
      };
    }
    await removeEntry(linkKey, store);
  }

  const clearance = opts.capture ? null : await getClearance();
  const options: CaptureOptions = {
    pageUrl,
    host,
    timeoutMs: opts.timeoutMs,
    settleMs: 4000,
    cookies: clearance?.cookie,
    userAgent: clearance?.userAgent,
    frames: opts.frames ?? false,
    onFrame: opts.onFrame,
    onFrameError: opts.onFrameError,
    onChallenge: opts.onChallenge,
    // The whole play session, not the first seconds: the page may start the video late, from its own code.
    generic: true,
    playMs: GENERIC_PLAY_MS,
  };
  const session = opts.session?.(options);
  const capture = opts.capture
    ? await opts.capture(pageUrl, { id: host, label: host, domains: [host], matches: () => true, pageUrl: (u: URL) => u.toString(), pick: () => null } as HostAdapter)
    : session
      ? await session.result
      : await capturePage(options);

  const challengeLine = capture.challengeInfo ? challengeSentence(capture.challengeInfo) : null;
  if (challengeLine && capture.challengeInfo?.how !== "none") console.log(`[webdl] generic: ${challengeLine}`);

  const pick = await genericPick(
    { requests: capture.requests, html: capture.html, finalUrl: capture.finalUrl, pageUrl, userAgent: capture.userAgent, cookies: capture.cookies },
    { fetchImpl: opts.fetchImpl, host },
  );
  if (!pick) {
    throw new WebdlError(
      `${genericMissSentence(capture.requests, capture.finalUrl || pageUrl)}. ` +
        `${capture.finalUrl && capture.finalUrl !== pageUrl ? `The page ended on ${capture.finalUrl}. ` : ""}` +
        `This usually means the player needs a click, the link is dead, or the cloud IP is blocked.`,
      502,
      "no-stream",
    );
  }
  const stream = pick.stream;
  stream.notes.unshift(pick.sentence);
  if (challengeLine && capture.challengeInfo?.how !== "none") stream.notes.unshift(challengeLine);
  if (opts.linkSession) {
    const { cookies, userAgent } = opts.linkSession;
    if (cookies) stream.headers.Cookie = [stream.headers.Cookie, cookies].filter(Boolean).join("; ");
    if (userAgent && !stream.headers["User-Agent"]) stream.headers["User-Agent"] = userAgent;
  }
  assertPublicUrl(stream.url, { allowLocalHosts: opts.allowLocalHosts });
  if (stream.kind === "hls" && stream.masterUrl) await expandHls(stream, opts.fetchImpl);
  if (stream.kind === "hls" && stream.durationSec === undefined) await readMediaPlaylist(stream, stream.url, opts.fetchImpl);
  if (!stream.live) {
    const total = await probeLink(stream, opts.fetchImpl);
    await putEntry(linkKey, { stream, total: total.total ?? 0 } satisfies CachedLink, ttlFor("link"), store);
  }
  return { stream, capture };
}

/**
 * Ask the host for one byte: is the link still alive, and what total does it report? A 401/403/404/410 means the link is
 * expired. A network error is not a death sentence: the caller keeps the cached link.
 */
async function probeLink(
  stream: Pick<ResolvedStream, "url" | "headers">,
  fetchImpl?: typeof fetch,
): Promise<{ dead: boolean; status: number; total: number | null }> {
  const doFetch = fetchImpl ?? fetch;
  try {
    const res = await doFetch(stream.url, {
      headers: { ...stream.headers, Range: "bytes=0-0" },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    const range = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
    const length = Number(res.headers.get("content-length") ?? "");
    const total = range ? Number(range[1]) : Number.isFinite(length) && length > 0 ? length : null;
    await res.body?.cancel().catch(() => {});
    return { dead: [401, 403, 404, 410].includes(res.status), status: res.status, total };
  } catch {
    return { dead: false, status: 0, total: null };
  }
}

/** A capture-shaped result for a cached link: nothing was opened, so it carries only what is known. */
function cachedCapture(pageUrl: string, stream: ResolvedStream): CaptureResult {
  return {
    finalUrl: pageUrl,
    title: "",
    html: "",
    requests: [],
    userAgent: stream.headers["User-Agent"] ?? "",
    cookies: stream.headers.Cookie ?? "",
    challenge: "none",
    log: ["cached host link: no browser started"],
    json: [],
  };
}

/** Verify the master playlist and replace `url` with the best variant. Never fails the whole resolution. */
async function expandHls(stream: ResolvedStream, fetchImpl?: typeof fetch): Promise<void> {
  const masterUrl = stream.masterUrl!;
  const master = await fetchPlaylist(masterUrl, stream.headers, { fetchImpl });
  if (!master.ok || !master.body) {
    stream.notes.push(`could not read the master manifest (${master.error ?? `HTTP ${master.status}`}); kept the master URL`);
    return;
  }
  if (isMasterPlaylist(master.body)) {
    const variants = parseMasterPlaylist(master.body, masterUrl);
    if (variants.length) {
      stream.variants = variants;
              stream.url = variants[0].url;
        const top = variants[0];
        if (!stream.notes.some((n) => n.startsWith("master lists"))) stream.notes.push(
        `master lists ${variants.length} variant(s); picked ${top.resolution ?? `${Math.round((top.bandwidth ?? 0) / 1000)} kbps`}`,
      );
      return;
    }
    stream.notes.push("master manifest had no variants; kept the master URL");
    return;
  }
  if (isMediaPlaylist(master.body)) {
    // The "master" was already the variant playlist.
    stream.durationSec = playlistDuration(master.body) ?? undefined;
    stream.live = isLivePlaylist(master.body);
    stream.notes.push("the manifest is a single media playlist (no variants)");
    return;
  }
  stream.notes.push("the manifest did not look like an HLS playlist");
}

async function readMediaPlaylist(stream: ResolvedStream, url: string, fetchImpl?: typeof fetch): Promise<void> {
  const r = await fetchPlaylist(url, stream.headers, { fetchImpl });
  if (!r.ok || !isMediaPlaylist(r.body)) return;
  const d = playlistDuration(r.body);
  if (d !== null) stream.durationSec = d;
  stream.live = isLivePlaylist(r.body);
  if (stream.live) stream.notes.push("the media playlist has no #EXT-X-ENDLIST: this looks like a live stream");
}
