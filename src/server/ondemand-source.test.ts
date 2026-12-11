/**
 * The stream-source rule and its order, without a torrent client, a browser or a database: one test per setting, the
 * local-file short circuit, the fallback in `both`, and the clear error in `web` with no stored page.
 */
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_STREAM_SOURCE, isStreamSource, noWebSource, planOnDemand, startOnDemand, type OnDemandDeps } from "./ondemand-source";

const deps = (over: Partial<OnDemandDeps> = {}) => {
  const log = vi.fn();
  const d = {
    localFile: async () => null,
    webPage: async () => "https://streamtape.com/e/abc",
    startTorrent: async () => ({ id: "t1", status: "metadata" }),
    startWeb: async () => ({ id: "w1" }),
    log,
    ...over,
  } as OnDemandDeps;
  return { d, log };
};

describe("planOnDemand", () => {
  it("maps the three settings to the sources it may use", () => {
    expect(planOnDemand("torrent")).toEqual({ tryTorrent: true, tryWeb: false });
    expect(planOnDemand("web")).toEqual({ tryTorrent: false, tryWeb: true });
    expect(planOnDemand("both")).toEqual({ tryTorrent: true, tryWeb: true });
  });

  it("knows only the three values", () => {
    expect(["torrent", "web", "both"].every(isStreamSource)).toBe(true);
    expect(isStreamSource("torrents")).toBe(false);
    expect(isStreamSource(undefined)).toBe(false);
  });
});

describe("startOnDemand", () => {
  it("serves a finished library file directly under every setting", async () => {
    for (const source of ["torrent", "web", "both"] as const) {
      const torrent = vi.fn(async () => ({ id: "t1" }));
      const web = vi.fn(async () => ({ id: "w1" }));
      const { d } = deps({ localFile: async () => ({ fileId: "f1" }), startTorrent: torrent, startWeb: web });
      await expect(startOnDemand({ source, deps: d })).resolves.toEqual({ local: { fileId: "f1" } });
      expect(torrent).not.toHaveBeenCalled();
      expect(web).not.toHaveBeenCalled();
    }
  });

  it("torrent: takes the torrent and never looks at the web host", async () => {
    const webPage = vi.fn(async () => "https://streamtape.com/e/abc");
    const web = vi.fn(async () => ({ id: "w1" }));
    const { d } = deps({ webPage, startTorrent: async () => ({ id: "t1" }) });
    await expect(startOnDemand({ source: "torrent", deps: d })).resolves.toEqual({ stream: { id: "t1" } });
    expect(webPage).not.toHaveBeenCalled();
    expect(web).not.toHaveBeenCalled();
  });

  it("torrent: a failure is the failure the player sees (no fallback)", async () => {
    const err = Object.assign(new Error("No sources found"), { status: 404 });
    const { d } = deps({ startTorrent: async () => { throw err; } });
    await expect(startOnDemand({ source: "torrent", deps: d })).rejects.toBe(err);
  });

  it("web: never starts a torrent and proxies the stored page", async () => {
    const torrent = vi.fn(async () => ({ id: "t1" }));
    const web = vi.fn(async (page: string) => ({ id: page.endsWith("abc") ? "w1" : "w2" }));
    const { d } = deps({ startTorrent: torrent, startWeb: web });
    await expect(startOnDemand({ source: "web", deps: d })).resolves.toEqual({ web: { id: "w1" } });
    expect(torrent).not.toHaveBeenCalled();
    expect(web).toHaveBeenCalledWith("https://streamtape.com/e/abc");
  });

  it("web: an item with no stored page gets the clear error", async () => {
    const { d } = deps({ webPage: async () => null });
    await expect(startOnDemand({ source: "web", deps: d })).rejects.toMatchObject({
      message: "No web host source for this item.",
      status: 404,
      code: "no-web-source",
    });
    expect(noWebSource().message).toBe("No web host source for this item.");
  });

  it("web: the setting does not wait for the torrent path at all", async () => {
    let torrentStarted = false;
    const { d } = deps({ startTorrent: async () => { torrentStarted = true; return { id: "t1" }; } });
    await startOnDemand({ source: "web", deps: d });
    expect(torrentStarted).toBe(false);
  });

  it("both: torrent first, so a working torrent never touches the web host", async () => {
    const web = vi.fn(async () => ({ id: "w1" }));
    const { d } = deps({ startTorrent: async () => ({ id: "t1" }), startWeb: web });
    await expect(startOnDemand({ source: "both", deps: d })).resolves.toEqual({ stream: { id: "t1" } });
    expect(web).not.toHaveBeenCalled();
  });

  it("both: falls back to the web host when the torrent cannot start, and logs one line with the reason", async () => {
    const { d, log } = deps({ startTorrent: async () => { throw new Error("no peers after 20 s"); } });
    await expect(startOnDemand({ source: "both", deps: d })).resolves.toEqual({ web: { id: "w1" } });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("torrent failed (no peers after 20 s)");
    expect(log.mock.calls[0][0]).toContain("falling back to the web host");
  });

  it("both: with no stored page the torrent error is what the player sees", async () => {
    const err = Object.assign(new Error("No sources found for this title"), { status: 404 });
    const { d, log } = deps({ webPage: async () => null, startTorrent: async () => { throw err; } });
    await expect(startOnDemand({ source: "both", deps: d })).rejects.toBe(err);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no web host source"));
  });
});

describe("default", () => {
  it("is both", () => {
    expect(DEFAULT_STREAM_SOURCE).toBe("both");
  });
});
