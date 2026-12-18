/** On-demand web candidates follow the source priority order and fall back to the next source. */
import { describe, expect, it, vi } from "vitest";
import { vidriftPageFor, webCandidateStream, webCandidates } from "./ondemand-web";

const query = { type: "movie" as const, tmdbId: 438631 };
const vidrift = "https://embed.vidrift.net/embed/movie/438631";

describe("on-demand web candidates", () => {
  it("puts VidRift first and the stored PrimeSrc page second by default", async () => {
    const out = await webCandidates({ query, storedPage: "https://voe.sx/e/abc", priority: ["vidrift", "primesrc"] });
    expect(out).toEqual([vidrift, "https://voe.sx/e/abc"]);
  });

  it("follows a custom order with PrimeSrc first", async () => {
    const out = await webCandidates({ query, storedPage: "https://voe.sx/e/abc", priority: ["primesrc", "vidrift"] });
    expect(out).toEqual(["https://voe.sx/e/abc", vidrift]);
  });

  it("asks PrimeSrc for a host page when no stored page exists", async () => {
    const lookup = vi.fn(async () => [{ name: "Voe", key: "k1" }]);
    const link = vi.fn(async () => "https://voe.sx/e/from-source");
    const out = await webCandidates({ query, priority: ["vidrift", "primesrc"], lookup, link });
    expect(out).toEqual([vidrift, "https://voe.sx/e/from-source"]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledTimes(1);
  });

  it("does not look up PrimeSrc until the consumer asks for the next candidate", async () => {
    const lookup = vi.fn(async () => [{ name: "Voe", key: "k1" }]);
    const link = vi.fn(async () => "https://voe.sx/e/from-source");
    const it = webCandidateStream({ query, priority: ["vidrift", "primesrc"], lookup, link })[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe(vidrift);
    expect(lookup).not.toHaveBeenCalled();
    expect((await it.next()).value).toBe("https://voe.sx/e/from-source");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a stored VidRift page as the PrimeSrc fallback", async () => {
    const lookup = vi.fn(async () => [{ name: "Voe", key: "k1" }]);
    const link = vi.fn(async () => "https://voe.sx/e/from-source");
    const out = await webCandidates({ query, storedPage: vidrift, priority: ["vidrift", "primesrc"], lookup, link });
    expect(out).toEqual([vidrift, "https://voe.sx/e/from-source"]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("still offers VidRift when the PrimeSrc lookup fails", async () => {
    const log = vi.fn();
    const out = await webCandidates({
      query,
      priority: ["primesrc", "vidrift"],
      lookup: async () => {
        throw new Error("source blocked");
      },
      log,
    });
    expect(out).toEqual([vidrift]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("source blocked"));
  });

  it("builds VidRift embed URLs for TV episodes and skips a query without a TMDb id", () => {
    expect(vidriftPageFor({ type: "tv", tmdbId: 1399, season: 2, episode: 3 })).toBe(
      "https://embed.vidrift.net/embed/tv/1399/2/3",
    );
    expect(vidriftPageFor({ type: "movie", imdbId: "tt1160419" })).toBeNull();
  });
});
