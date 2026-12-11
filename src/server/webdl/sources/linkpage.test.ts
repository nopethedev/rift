/**
 * The source link call through the browser page, with a fake capture: the JSON read from the page, the in-page fetch
 * fallback, the challenge that never clears, and the cookies the answer carries.
 */
import { describe, expect, it } from "vitest";
import { fetchJsonFromPage, type SessionDeps } from "./session";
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

  it("fails with one sentence when the challenge never clears", async () => {
    await expect(
      fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
        timeoutMs: 90_000,
        capture: capture({ bodyText: "Just a moment...", challenge: "unsolved", challengeClicked: true, cookies: "" }),
      }),
    ).rejects.toThrow(/stayed behind a Cloudflare challenge for 90 s \(the checkbox was clicked once and the page did not move on\)/);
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
