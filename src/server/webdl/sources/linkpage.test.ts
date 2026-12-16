/**
 * The source link call through the browser page, with a fake capture: the JSON read from the page, the in-page fetch
 * fallback, the challenge that never clears, and the cookies the answer carries.
 */
import { describe, expect, it, vi } from "vitest";
import { fetchJsonFromPage, sourceCaptureBudgetMs, sourceChallengeBudgetMs, sourceSelfChallengeMs, type SessionDeps } from "./session";
import { challengeSentence, nopechaLine } from "../types";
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
      /^challenge: unsolved after 90\.0 s — cloudflare challenge on the source endpoint — a tick box was clicked and the page did not move on · https:\/\/primesrc\.me\/api\/v1\/l\?key=\*\*\* · HTTP 200 · text\/html · Just a moment\.\.\.$/,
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
    ).rejects.toThrow(
      /^challenge: unsolved after 11\.4 s — cloudflare challenge on the source endpoint — no tick box was on the page · https:\/\/primesrc\.me\/api\/v1\/l\?key=\*\*\* · HTTP 0 · text\/html · \(empty body\) · hint: the container's IP address is likely flagged by cloudflare/,
    );
  });

  it("names a spinner-only page, then says what the owner can change", async () => {
    await expect(
      fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", {
        timeoutMs: 30_000,
        capture: capture({
          bodyText: "",
          challenge: "unsolved",
          challengeClicked: false,
          challengeInfo: {
            state: "unsolved",
            how: "unsolved",
            seconds: 30.0,
            kind: "self",
            note: "waiting for cloudflare to clear itself (no checkbox on the page)",
          },
        }),
      }),
    ).rejects.toThrow(
      /— cloudflare challenge on the source endpoint — waiting for cloudflare to clear itself \(no checkbox on the page\) · https:\/\/primesrc\.me\/api\/v1\/l\?key=\*\*\* · HTTP 0 · text\/html · \(empty body\) · hint: the container's IP address is likely flagged by cloudflare — send the browser through your own proxy with WEB_DL_PROXY, or run the downloader on your home box$/,
    );
  });
});

describe("the challenge sentence a row shows", () => {
  it("says which page it was, in plain words, with the seconds", () => {
    expect(
      challengeSentence({
        state: "solved",
        how: "itself",
        seconds: 8.4,
        kind: "self",
        note: "waiting for cloudflare to clear itself (no checkbox on the page)",
      }),
    ).toBe("challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 8.4 s");
    expect(
      challengeSentence({ state: "solved", how: "click", seconds: 3.2, kind: "widget", note: "a tick box is on the page" }),
    ).toBe("challenge: a tick box is on the page — the browser's humanizer clicked it, cleared after 3.2 s");
    // Several clicks in two rounds: the row says how much work the humanizer did.
    expect(
      challengeSentence({
        state: "solved",
        how: "click",
        seconds: 12.4,
        kind: "widget",
        note: "a tick box is on the page",
        clicks: 5,
        rounds: 2,
      }),
    ).toBe("challenge: a tick box is on the page — the browser's humanizer clicked it 5 time(s) in 2 round(s), cleared after 12.4 s");
    expect(
      challengeSentence({
        state: "unsolved",
        how: "unsolved",
        seconds: 25.0,
        kind: "widget",
        note: "a tick box is on the page",
        clicks: 6,
        rounds: 3,
      }),
    ).toBe("challenge: unsolved after 25.0 s — a tick box is on the page — the browser's humanizer clicked 6 time(s) in 3 round(s)");
    expect(
      challengeSentence({ state: "unsolved", how: "unsolved", seconds: 90.0, kind: "self", note: "waiting for cloudflare to clear itself (no checkbox on the page)" }),
    ).toBe("challenge: unsolved after 90.0 s — waiting for cloudflare to clear itself (no checkbox on the page)");
    // A capture from before the classification keeps its old sentence.
    expect(challengeSentence({ state: "solved", how: "itself", seconds: 3.2 })).toBe("challenge cleared itself in 3.2 s");
    // The Rust solver's clearance names itself in the row.
    expect(
      challengeSentence({ state: "solved", how: "cfsolve", seconds: 1.2, summary: "cfsolve: clearance ok" }),
    ).toBe("challenge cleared by cfsolve in 1.2 s · cfsolve: clearance ok");
  });

  it("says whether NopeCHA is in the browser, in plain words", () => {
    expect(nopechaLine({ loaded: true })).toBe("nopecha: loaded");
    expect(nopechaLine({ loaded: false, detail: "NOPECHA_KEY is not set" })).toBe("nopecha: not loaded (NOPECHA_KEY is not set)");
    expect(nopechaLine({ loaded: false, detail: "not loaded (no manifest.json in /opt/camoufox-addons/noptcha)" })).toBe(
      "nopecha: not loaded (no manifest.json in /opt/camoufox-addons/noptcha)",
    );
    // The source endpoint's Cloudflare challenge belongs to the humanizer: the line says "not used", not "missing".
    expect(
      nopechaLine({ loaded: false, skipped: true, detail: "the cloudflare challenge here is handled by the browser's humanizer" }),
    ).toBe("nopecha: not used here (the cloudflare challenge here is handled by the browser's humanizer)");
    expect(nopechaLine(null)).toBeNull();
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

  it("gives the self-resolving case the full 90 s, and the click path its own budget", async () => {
    expect(sourceSelfChallengeMs()).toBe(90_000);
    expect(sourceSelfChallengeMs("2000")).toBe(5_000);
    expect(sourceSelfChallengeMs("600000")).toBe(90_000);
    expect(sourceCaptureBudgetMs()).toBe(90_000);
    const capture = vi.fn(
      async (_opts: Parameters<SessionDeps["capture"]>[0]) =>
        pageOf({ bodyText: "Just a moment...", challenge: "unsolved", challengeClicked: false, cookies: "" }),
    ) as unknown as SessionDeps["capture"];
    await expect(fetchJsonFromPage("https://primesrc.me/api/v1/l?key=abc", { capture })).rejects.toThrow(
      /^challenge: unsolved after 90\.0 s — cloudflare challenge on the source endpoint/,
    );
    // One budget for the whole call (a spinner may take all of it), and the click path told apart from it.
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 90_000, challengeClickMs: 25_000 }));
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
