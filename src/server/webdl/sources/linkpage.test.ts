/**
 * The source link call through the browser page, with a fake capture: the JSON read from the page, the in-page fetch
 * fallback, the challenge that never clears, and the cookies the answer carries.
 */
import { describe, expect, it, vi } from "vitest";
import { fetchJsonFromPage, sourceChallengeBudgetMs, type SessionDeps } from "./session";
import { primesrcProvider } from "./primesrc";
import type { CaptureResult } from "../engine";

const pageOf = (over: Partial<CaptureResult>): CaptureResult =>
  ({
    finalUrl: "https://primesrc.me/api/v1/l?key=abc",
    title: "",
    html: "",
    requests: [],
    userAgent: "Mozilla/5.0 (browser)",
    cookies: "cf_clearance=abc; __cf_bm=def",
    challenge: "none",
    log: [],
    json: [],
    ...over,
  }) as CaptureResult;

const capture = (over: Partial<CaptureResult>, calls: string[] = []): SessionDeps["capture"] =>
  async () => {
    calls.push("capture");
    return pageOf(over);
  };

describe("fetchJsonFromPage", () => {
  it("reads the JSON from the page body when the endpoint was opened directly", async () => {
    const out = await fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
      capture: capture({ bodyText: '{"link":"https://streamtape.com/e/abc123","host":"Streamtape","host_id":7}' }),
    });
    expect(out.strategy).toBe("page");
    expect(JSON.parse(out.body).link).toBe("https://streamtape.com/e/abc123");
    expect(out.cookies).toContain("cf_clearance=abc");
    expect(out.userAgent).toContain("Mozilla");
  });

  it("falls back to the in-page fetch when the page itself is not JSON", async () => {
    const out = await fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
      capture: capture({
        bodyText: "Performing security verification",
        json: [{ url: "https://primesrc.me/api/v1/l?key=abc", status: 200, body: '{"link":"https://voe.sx/e/xyz"}' }],
      }),
    });
    expect(out.strategy).toBe("page-fetch");
    expect(JSON.parse(out.body).link).toBe("https://voe.sx/e/xyz");
  });

  it("fails with the unsolved sentence and the time it took", async () => {
    await expect(
      fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
        timeoutMs: 90_000,
        capture: capture({ bodyText: "Just a moment...", challenge: "unsolved", challengeClicked: true, cookies: "" }),
      }),
    ).rejects.toThrow(
      // The cause first, then the endpoint (key masked), the status, the content type and the body.
      /^challenge: unsolved after 90\.0 s — cloudflare challenge on the source endpoint — click to clear \(the checkbox was clicked once and the page did not move on\) · https:\/\/primesrc\.me\/api\/v1\/l\?key=\*\*\* · HTTP 200 · text\/html · Just a moment\.\.\.$/,
    );
  });

  it("uses the measured challenge time when the browser reports one", async () => {
    await expect(
      fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
        capture: capture({
          bodyText: "",
          challenge: "unsolved",
          challengeClicked: false,
          cookies: "",
          challengeInfo: { state: "unsolved", how: "unsolved", seconds: 11.4 },
        }),
      }),
    ).rejects.toThrow(/^challenge: unsolved after 11\.4 s — cloudflare challenge on the source endpoint — click to clear/);
  });

  it("names that no checkbox could be clicked", async () => {
    await expect(
      fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
        timeoutMs: 30_000,
        capture: capture({ bodyText: "", challenge: "unsolved", challengeClicked: false }),
      }),
    ).rejects.toThrow(/no checkbox could be clicked/);
  });
});

describe("the source challenge budget", () => {
  it("defaults to 25 s, and the env value is clamped to 5..90 s", () => {
    expect(sourceChallengeBudgetMs()).toBe(25_000);
    expect(sourceChallengeBudgetMs("")).toBe(25_000);
    expect(sourceChallengeBudgetMs("0")).toBe(25_000);
    expect(sourceChallengeBudgetMs("abc")).toBe(25_000);
    expect(sourceChallengeBudgetMs("8000")).toBe(8_000);
    expect(sourceChallengeBudgetMs("2000")).toBe(5_000);
    expect(sourceChallengeBudgetMs("600000")).toBe(90_000);
  });

  it("hands the budget to the browser, so a blocked link fails in that time", async () => {
    const capture = vi.fn(
      async (_opts: Parameters<SessionDeps["capture"]>[0]) =>
        pageOf({ bodyText: "Just a moment...", challenge: "unsolved", challengeClicked: false, cookies: "" }),
    ) as unknown as SessionDeps["capture"];
    await expect(fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", { capture })).rejects.toThrow(
      /^challenge: unsolved after 25\.0 s — cloudflare challenge on the source endpoint/,
    );
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 25_000 }));
  });
});

describe("the link call", () => {
  it("goes through the page and keeps its cookies and UA for the media request", async () => {
    const calls: string[] = [];
    const link = await primesrcProvider.link("abc", {
      page: async (url) => {
        calls.push(url);
        return {
          status: 200,
          body: '{"link":"https://streamtape.com/e/abc123","host":"Streamtape","host_id":7}',
          cookies: "cf_clearance=abc",
          userAgent: "Mozilla/5.0 (browser)",
        };
      },
    });
    expect(calls[0]).toBe("https://primesrc.me/api/v1/l?key=abc");
    expect(link.link).toBe("https://streamtape.com/e/abc123");
    expect(link.cookies).toBe("cf_clearance=abc");
    expect(link.userAgent).toContain("Mozilla");
  });
});
