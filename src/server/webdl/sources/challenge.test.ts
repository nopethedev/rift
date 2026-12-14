/**
 * The source API behind Cloudflare: the same cleared session as the host pages.
 *
 * A challenge answer on `/l` gets the owner's saved click, a hand-off, and one retry with the cookies that run exported.
 * A cleared answer is kept for the link TTL and reused; a challenge page is never stored and never called "not JSON".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJsonFromPage, fetchSourceJson, forgetSourceSessions, type SourceCaptureOptions } from "./session";
import { primesrcProvider } from "./primesrc";
import { memoryStore } from "../cache";
import { CHALLENGE_HTML, MOVIE_LINK, MOVIE_SEARCH } from "./fixtures";
import type { CaptureResult } from "../engine";
import type { SavedCalibration } from "../calibration";

const URL_L = "https://primesrc.test/api/v1/l?key=abc";

/**
 * The owner's case (2026-12-14): the challenge really cleared, and the page then rendered blank. The verdict must say
 * `cleared, page empty` with the page's own facts, and it must never say `unsolved` or blame the solver.
 */
const clearedButEmpty = (): CaptureResult =>
  clearedCapture({
    bodyText: "",
    json: [{ url: URL_L, status: 200, body: "", contentType: "text/html; charset=utf-8", strategy: "same-context" }],
  });

const SAVED: SavedCalibration = {
  id: "cal-1",
  host: "primesrc.test",
  domain: "primesrc.test",
  pattern: "primesrc.test/api/*",
  purpose: "challenge",
  x: 0.5,
  y: 0.4,
  width: 1280,
  height: 800,
  uses: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
};

/** What Cloudflare answers an uncleared session: the challenge page, never JSON. */
const challengeCapture = (over: Partial<CaptureResult> = {}): CaptureResult => ({
  finalUrl: URL_L,
  title: "Just a moment...",
  html: CHALLENGE_HTML,
  requests: [],
  userAgent: "Mozilla/5.0 (browser)",
  cookies: "cf_clearance=cleared; __cf_bm=cleared",
  challenge: "unsolved",
  challengeClicked: true,
  challengeInfo: { state: "unsolved", how: "unsolved", seconds: 8.2 },
  log: [],
  json: [],
  bodyText: "Just a moment...",
  ...over,
});

/** What the same session answers once the challenge is passed. */
const clearedCapture = (over: Partial<CaptureResult> = {}): CaptureResult => ({
  ...challengeCapture(),
  title: "PrimeSrc",
  html: "",
  challenge: "solved",
  challengeInfo: { state: "solved", how: "click", seconds: 4.1 },
  cookies: "cf_clearance=cleared",
  bodyText: MOVIE_LINK,
  ...over,
});

beforeEach(() => forgetSourceSessions());

describe("a challenge on the source API", () => {
  it("puts the saved click down first and retries the API call once with the cleared session", async () => {
    const calls: SourceCaptureOptions[] = [];
    const marked: string[] = [];
    let n = 0;
    const capture = async (opts: SourceCaptureOptions) => {
      calls.push(opts);
      n += 1;
      return n === 1
        ? challengeCapture({ calibrationUsed: "challenge" })
        : clearedCapture({ calibrationUsed: "challenge" });
    };
    const out = await fetchJsonFromPage(URL_L, {
      capture,
      cache: false,
      savedClick: async () => SAVED,
      markUsed: async (id) => {
        marked.push(id);
      },
    });
    expect(calls).toHaveLength(2);
    // The saved click goes into the capture that runs BEFORE any automatic attempt.
    expect(calls[0].calibration).toEqual({ x: 0.5, y: 0.4, purpose: "challenge" });
    // The retry carries the session the challenged run exported, for this host only.
    expect(calls[1].cookies).toContain("cf_clearance=cleared");
    expect(calls[1].calibration).toEqual({ x: 0.5, y: 0.4, purpose: "challenge" });
    expect(out.body).toBe(MOVIE_LINK);
    expect(marked).toEqual(["cal-1"]);
  });

  it("reports a challenge, never 'not JSON', when no saved click fixes it", async () => {
    const err = (await fetchJsonFromPage(URL_L, {
      capture: async () => challengeCapture({ cookies: "" }),
      cache: false,
      savedClick: async () => null,
    }).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("challenge: unsolved");
    expect(err.message).not.toContain("not JSON");
  });

  it("names a challenge page in the provider's link call, never a JSON parse error", async () => {
    const err = (await primesrcProvider
      .link("abc", { page: async () => ({ status: 403, body: CHALLENGE_HTML }) })
      .catch((e: Error) => e)) as Error;
    expect(err.message).toContain("cloudflare challenge on the source endpoint — click to clear");
    expect(err.message).toContain("HTTP 403");
    expect(err.message).toContain("key=***");
    expect(err.message).not.toContain("not JSON");
  });

  it("deletes a saved clearance the challenge refused, then still asks once with the new session", async () => {
    const calls: SourceCaptureOptions[] = [];
    const clear = vi.fn(async () => undefined);
    let n = 0;
    const capture = async (opts: SourceCaptureOptions) => {
      calls.push(opts);
      n += 1;
      return n === 1
        ? challengeCapture({ json: [{ url: URL_L, status: 403, body: CHALLENGE_HTML }] })
        : clearedCapture({ json: [{ url: URL_L, status: 200, body: MOVIE_LINK, strategy: "same-context" }] });
    };
    const out = await fetchJsonFromPage(URL_L, {
      capture,
      cache: false,
      clear,
      clearance: async () => ({ cookie: "cf_clearance=old", userAgent: "Mozilla/5.0 (old)", source: "settings" }),
      savedClick: async () => null,
    });
    expect(clear).toHaveBeenCalledWith(403, URL_L);
    expect(out.body).toBe(MOVIE_LINK);
  });
});

describe("the cleared source answer", () => {
  it("is cached for the link TTL: the second call opens no browser", async () => {
    const store = memoryStore();
    const capture = vi.fn(async () => clearedCapture());
    const first = await fetchJsonFromPage(URL_L, { capture, store });
    const second = await fetchJsonFromPage(URL_L, { capture, store });
    expect(first.body).toBe(MOVIE_LINK);
    expect(second.body).toBe(MOVIE_LINK);
    expect(capture).toHaveBeenCalledTimes(1);
    const rows = await store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe(`link:${URL_L}`);
  });

  it("never caches a challenge page", async () => {
    const store = memoryStore();
    const capture = async () => challengeCapture({ cookies: "" });
    await expect(fetchJsonFromPage(URL_L, { capture, store, savedClick: async () => null })).rejects.toThrow(/challenge/);
    expect(await store.list()).toEqual([]);
  });

  it("gives the lookup the same saved click and hand-off as the link call", async () => {
    const calls: SourceCaptureOptions[] = [];
    const onHandoff = vi.fn();
    const capture = async (opts: SourceCaptureOptions) => {
      calls.push(opts);
      return challengeCapture({ json: [{ url: "https://primesrc.test/api/v1/s?imdb=tt1&type=movie", status: 403, body: CHALLENGE_HTML }] });
    };
    const http = vi.fn(async () => ({ status: 200, body: MOVIE_SEARCH, contentType: "application/json" }));
    const out = await fetchSourceJson("https://primesrc.test/api/v1/s?imdb=tt1&type=movie", {
      capture,
      http,
      handoffMs: 30_000,
      onHandoff,
      savedClick: async () => SAVED,
    });
    expect(out.status).toBe(200);
    expect(calls[0].calibration).toEqual({ x: 0.5, y: 0.4, purpose: "challenge" });
    expect(calls[0].handoffMs).toBe(30_000);
    expect(typeof calls[0].onHandoff).toBe("function");
  });

  it("reuses the cleared cookies for the next call on that host", async () => {
    const calls: SourceCaptureOptions[] = [];
    const capture = async (opts: SourceCaptureOptions) => {
      calls.push(opts);
      return clearedCapture();
    };
    await fetchJsonFromPage(URL_L, { capture, cache: false, savedClick: async () => null });
    await fetchJsonFromPage("https://primesrc.test/api/v1/s?imdb=tt1&type=movie", { capture, cache: false, savedClick: async () => null });
    expect(calls).toHaveLength(2);
    expect(calls[1].cookies).toContain("cf_clearance=cleared");
    expect(calls[1].userAgent).toContain("Mozilla");
  });

  it("keeps a cleared server list for the TTL, and keeps nothing when the source answers a challenge", async () => {
    const store = memoryStore();
    const query = { type: "movie" as const, imdbId: "tt0110357" };
    const fetchJson = vi.fn(async () => ({ status: 200, body: MOVIE_SEARCH, contentType: "application/json" }));
    const first = await primesrcProvider.lookup(query, { fetchJson, store });
    const second = await primesrcProvider.lookup(query, { fetchJson, store });
    expect(first).toHaveLength(2);
    expect(second).toEqual(first);
    expect(fetchJson).toHaveBeenCalledTimes(1);

    const empty = memoryStore();
    const challenged = vi.fn(async () => {
      throw new Error("challenge: unsolved after 25.0 s");
    });
    await expect(primesrcProvider.lookup(query, { fetchJson: challenged, store: empty })).rejects.toThrow(/challenge/);
    expect(await empty.list()).toEqual([]);
  });
});

describe("a challenge that clears and leaves an empty page", () => {
  it("says cleared, page empty on the link call, and never blames the solver", async () => {
    const error = (await fetchJsonFromPage(URL_L, {
      capture: async () => clearedButEmpty(),
      cache: false,
      savedClick: async () => null,
    }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-cleared-empty");
    expect(error.message).toMatch(/^cleared, page empty/);
    expect(error.message).not.toMatch(/unsolved/i);
    // The page's own facts travel with the sentence: status, content type, first bytes.
    expect(error.message).toContain("HTTP 200");
    expect(error.message).toContain("text/html");
    expect(error.message).toContain("(empty body)");
    expect(error.message).toContain("the challenge passed");
  });

  it("says the same on the list call", async () => {
    const error = (await fetchSourceJson(URL_L, {
      capture: async () => clearedButEmpty(),
      http: async () => ({ status: 200, body: "", contentType: "text/html" }),
    }).catch((e: unknown) => e)) as Error & { code?: string };
    expect(error.code).toBe("source-cleared-empty");
    expect(error.message).toMatch(/^cleared, page empty/);
    expect(error.message).not.toMatch(/unsolved/i);
    expect(error.message).toContain("HTTP 200");
  });

  it("keeps an empty answer out of the cache and out of the rows", async () => {
    const store = memoryStore();
    await fetchJsonFromPage(URL_L, { capture: async () => clearedButEmpty(), store, savedClick: async () => null }).catch(() => {});
    expect(await store.list()).toEqual([]);
  });
});
