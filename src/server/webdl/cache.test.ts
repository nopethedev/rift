/**
 * The WebCache rules, with a memory store and fakes: a source hit does not call the source, a link hit does not start a
 * browser, an expired or dead entry is thrown away, a failure is never stored, and the sweep keeps the table small.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cachedLookup,
  getEntry,
  keys,
  maxRows,
  memoryStore,
  putEntry,
  sweepCache,
  ttlFor,
  type CacheRow,
  type CachedLink,
} from "./cache";
import { primesrcProvider } from "./sources/primesrc";
import { resolveHostUrl } from "./resolve";
import { streamtapeFixture, UA } from "./fixtures";
import type { CaptureResult } from "./engine";

const serversJson = JSON.stringify({
  servers: [{ name: "Streamtape", key: "k1", quality: "720p", file_name: "a.mp4", file_size: "1.4 GB" }],
});
const jsonFetch = (body = serversJson, status = 200) => async () => ({ status, body, contentType: "application/json" });

const query = { type: "movie" as const, imdbId: "tt0110357" };

function captureOf(f: ReturnType<typeof streamtapeFixture>): CaptureResult {
  return {
    finalUrl: f.pageUrl,
    title: f.title,
    html: f.html,
    requests: f.requests,
    userAgent: f.userAgent,
    cookies: f.cookies,
    challenge: "nope" as never,
    log: [],
    json: [],
  };
}

/** One byte of the stream, with the total in Content-Range. */
const probeFetch = (total: number, status = 206): typeof fetch =>
  (async () => {
    if (status !== 206) return new Response("no", { status });
    return new Response(null, { status: 206, headers: { "content-range": `bytes 0-0/${total}` } });
  }) as typeof fetch;

afterEach(() => {
  delete process.env.WEB_DL_CACHE_MAX_ROWS;
  delete process.env.WEB_DL_SOURCE_TTL_MS;
});

describe("an episode's list", () => {
  it("is keyed by show, season and episode, and asked once per episode", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch());
    const ep1 = { type: "tv" as const, tmdbId: 32726, imdbId: "tt0944947", season: 1, episode: 1 };
    const ep2 = { ...ep1, episode: 2 };
    const later = { ...ep1, season: 2 };
    // The key asks by the id the request really uses (TMDb for a show), and never shares a row between episodes.
    expect(keys.source(ep1, "b")).toBe("source:b:tv:tmdb:32726:s1:e1");
    expect(keys.source(ep2, "b")).toBe("source:b:tv:tmdb:32726:s1:e2");
    expect(keys.source(later, "b")).toBe("source:b:tv:tmdb:32726:s2:e1");

    await primesrcProvider.lookup(ep1, { fetchJson, store });
    await primesrcProvider.lookup(ep1, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(1); // the same episode: one week of the same list, no second challenge
    await primesrcProvider.lookup(ep2, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(2); // a different episode: its own list
    expect((await store.list()).map((r) => r.key).sort()).toEqual([
      "source:https://primesrc.me/api/v1:tv:tmdb:32726:s1:e1",
      "source:https://primesrc.me/api/v1:tv:tmdb:32726:s1:e2",
    ]);
  });
});

describe("an entry from an older build", () => {
  const base = "https://primesrc.me/api/v1";
  const body = JSON.stringify({ servers: [{ name: "Voe", key: "v1" }] });

  it("has no route, so it is dropped and the source is asked again instead of failing on route.label", async () => {
    const store = memoryStore();
    const key = keys.sourceLookup(query, base);
    // The shape the lookup cached before the route field existed: servers and a page, no route.
    await store.put({
      key,
      value: JSON.stringify({ servers: [{ name: "Voe", key: "old" }], pageUrl: "https://primewire.channel/movie/1-x" }),
      storedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
    });
    const fetchJson = vi.fn(jsonFetch(body));
    const found = await primesrcProvider.lookupResult!(query, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(found.route.label).toBe("via the primesrc api");
    expect(JSON.parse((await store.get(key))!.value).route.label).toBe("via the primesrc api");
  });

  it("keeps the plain list and the lookup under their own keys, so one shape is never read as the other", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch(body));
    await primesrcProvider.lookup(query, { fetchJson, store });
    const found = await primesrcProvider.lookupResult!(query, { fetchJson, store });
    expect(found.servers).toHaveLength(1);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect((await store.list()).map((r) => r.key).sort()).toEqual([keys.source(query, base), keys.sourceLookup(query, base)].sort());
  });

  it("drops a bad entry under the lookup key and asks the source again, never trusting it", async () => {
    for (const bad of [
      { servers: "nope", route: { id: "api", label: "via the primesrc api" } },
      { servers: [], route: { id: "api", label: "via the primesrc api" } },
      { servers: [{ name: "Voe", key: "old" }], route: { id: "api", label: "   " } },
    ]) {
      const store = memoryStore();
      const key = keys.sourceLookup(query, base);
      await store.put({
        key,
        value: JSON.stringify(bad),
        storedAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
      });
      const fetchJson = vi.fn(jsonFetch(body));
      const found = await primesrcProvider.lookupResult!(query, { fetchJson, store });
      expect(fetchJson).toHaveBeenCalledTimes(1);
      expect(found.servers).toHaveLength(1);
      expect(found.route.label).toBe("via the primesrc api");
      expect(JSON.parse((await store.get(key))!.value)).toMatchObject({
        servers: [{ name: "Voe", key: "v1" }],
        route: { label: "via the primesrc api" },
      });
    }
  });
});

describe("source cache", () => {
  it("a hit does not call the source at all", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch());
    const first = await primesrcProvider.lookup(query, { fetchJson, store });
    expect(first).toHaveLength(1);
    expect(fetchJson).toHaveBeenCalledTimes(1);

    const second = await primesrcProvider.lookup(query, { fetchJson, store });
    expect(second).toEqual(first);
    expect(fetchJson).toHaveBeenCalledTimes(1); // hit: no second call
  });

  it("a miss stores the list, and the next call is a hit with an age", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch());
    await primesrcProvider.lookup(query, { fetchJson, store });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void logs.push(a.join(" "));
    try {
      await primesrcProvider.lookup(query, { fetchJson, store });
    } finally {
      console.log = orig;
    }
    expect(logs.some((l) => /source cache hit \(\d+ s\)/.test(l))).toBe(true);
    expect(logs.some((l) => /source cache miss: fetching/.test(l))).toBe(false);
  });

  it("keeps the list for one week by default, and WEB_DL_SOURCE_TTL_MS sets it", async () => {
    const day = 24 * 3600_000;
    expect(ttlFor("source")).toBe(7 * day);
    expect(ttlFor("link")).toBe(5 * 60_000); // the host link cache stays five minutes

    const store = memoryStore();
    const before = Date.now();
    await primesrcProvider.lookup(query, { fetchJson: jsonFetch(), store });
    const row = (await store.get(keys.source(query, primesrcProvider.baseUrl()))) as CacheRow;
    expect(row.expiresAt - row.storedAt).toBe(7 * day);
    expect(row.storedAt).toBeGreaterThanOrEqual(before);

    process.env.WEB_DL_SOURCE_TTL_MS = String(60_000);
    expect(ttlFor("source")).toBe(60_000);
  });

  it("a second lookup inside the week makes no source call, one after it does", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch());
    await primesrcProvider.lookup(query, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(1);

    // Six days later the stored list is still served: no source call at all.
    const key = keys.source(query, primesrcProvider.baseUrl());
    const row = (await store.get(key)) as CacheRow;
    await store.put({ ...row, storedAt: row.storedAt - 6 * 24 * 3600_000 });
    await primesrcProvider.lookup(query, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(1);

    // Past the seven days the entry is gone and the source is asked again.
    const expired = (await store.get(key)) as CacheRow;
    await store.put({ ...expired, expiresAt: Date.now() - 1 });
    await primesrcProvider.lookup(query, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it("a failed lookup is never cached", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(async () => {
      throw new Error("the source answered with a challenge page");
    });
    await expect(primesrcProvider.lookup(query, { fetchJson, store })).rejects.toThrow(/challenge/);
    expect(await store.list()).toEqual([]);
    // The next call asks again instead of serving a stored failure.
    await expect(primesrcProvider.lookup(query, { fetchJson, store })).rejects.toThrow(/challenge/);
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it("an empty list is never cached", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch(JSON.stringify({ servers: [] })));
    const first = await primesrcProvider.lookup(query, { fetchJson, store });
    expect(first).toEqual([]);
    expect(await store.list()).toEqual([]);
    await primesrcProvider.lookup(query, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it("an expired entry is not served", async () => {
    const store = memoryStore();
    const fetchJson = vi.fn(jsonFetch());
    await primesrcProvider.lookup(query, { fetchJson, store });
    const key = keys.source(query, primesrcProvider.baseUrl());
    const row = await store.get(key);
    await store.put({ ...(row as CacheRow), expiresAt: Date.now() - 1 });
    await primesrcProvider.lookup(query, { fetchJson, store });
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it("never keeps an empty list or a failed call", async () => {
    const empty = memoryStore();
    await primesrcProvider.lookup(query, { fetchJson: jsonFetch(JSON.stringify({ servers: [] })), store: empty });
    expect(await empty.list()).toEqual([]);

    const failed = memoryStore();
    await expect(
      primesrcProvider.lookup(query, {
        fetchJson: async () => {
          throw new Error("challenge page");
        },
        store: failed,
      }),
    ).rejects.toThrow();
    expect(await failed.list()).toEqual([]);
  });
});

describe("host link cache", () => {
  const resolveOnce = async (store: ReturnType<typeof memoryStore>, capture: () => Promise<CaptureResult>, fetchImpl: typeof fetch) =>
    resolveHostUrl("https://streamtape.com/e/abc123", { capture, fetchImpl, store });

  it("a hit starts no browser and keeps the media URL", async () => {
    const store = memoryStore();
    const f = streamtapeFixture();
    const first = await resolveOnce(store, async () => captureOf(f), probeFetch(1000));
    const capture = vi.fn(async () => captureOf(f));
    const second = await resolveOnce(store, capture, probeFetch(1000));
    expect(capture).not.toHaveBeenCalled();
    expect(second.capture.log[0]).toContain("no browser started");
    expect(second.stream.url).toBe(first.stream.url);
    expect((await store.list()).length).toBe(1);
  });

  it("a 410 on the cached link deletes it and resolves the page again", async () => {
    const store = memoryStore();
    const f = streamtapeFixture();
    await resolveOnce(store, async () => captureOf(f), probeFetch(1000));
    const capture = vi.fn(async () => captureOf(f));
    await resolveOnce(store, capture, probeFetch(0, 410));
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("a changed total is not served from the cache", async () => {
    const store = memoryStore();
    const f = streamtapeFixture();
    await resolveOnce(store, async () => captureOf(f), probeFetch(1000));
    const capture = vi.fn(async () => captureOf(f));
    await resolveOnce(store, capture, probeFetch(2000));
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("stores the headers and a redacted view for logs", async () => {
    const store = memoryStore();
    const f = streamtapeFixture();
    await resolveOnce(store, async () => captureOf(f), probeFetch(1000));
    const row = (await store.list())[0];
    const entry = JSON.parse(row.value) as CachedLink;
    expect(entry.total).toBe(1000);
    expect(entry.stream.headers["User-Agent"]).toBeTruthy();
    const { redactedForLog } = await import("./cache");
    expect(redactedForLog({ Cookie: "sid=secret", Referer: "x" }).Cookie).toBe("[redacted]");
  });
});

describe("lifetimes and sweep", () => {
  it("TMDb entries live 7 days and stay a hit after 6", async () => {
    expect(ttlFor("tmdb")).toBe(7 * 24 * 3600_000);
    const store = memoryStore();
    const day = 24 * 3600_000;
    await store.put({
      key: keys.tmdb("movie", 8587),
      value: JSON.stringify({ title: "The Lion King" }),
      storedAt: Date.now() - 6 * day,
      expiresAt: Date.now() + day,
    });
    const produce = vi.fn(async () => ({ title: "fresh" }));
    const v = await cachedLookup({ kind: "tmdb", key: keys.tmdb("movie", 8587), name: "tmdb", store, produce });
    expect(v).toEqual({ title: "The Lion King" });
    expect(produce).not.toHaveBeenCalled();
  });

  it("the sweep deletes expired rows and keeps fresh ones", async () => {
    const store = memoryStore([
      { key: "old", value: "1", storedAt: Date.now() - 1000, expiresAt: Date.now() - 1 },
      { key: "new", value: "2", storedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 },
    ]);
    const removed = await sweepCache(store);
    expect(removed).toBe(1);
    expect((await store.list()).map((r) => r.key)).toEqual(["new"]);
  });

  it("expired rows are deleted when they are read", async () => {
    const store = memoryStore([{ key: "k", value: "1", storedAt: 1, expiresAt: Date.now() - 1 }]);
    expect(await getEntry("k", store)).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it("keeps at most WEB_DL_CACHE_MAX_ROWS rows, oldest first", async () => {
    process.env.WEB_DL_CACHE_MAX_ROWS = "3";
    expect(maxRows()).toBe(3);
    const store = memoryStore();
    for (let i = 0; i < 5; i++) {
      await putEntry(`k${i}`, { i }, 60_000, store);
      await new Promise((r) => setTimeout(r, 2));
    }
    const left = (await store.list()).map((r) => r.key).sort();
    expect(left).toEqual(["k2", "k3", "k4"]);
  });
});
