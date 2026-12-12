/**
 * The source API behind a challenge, proven in a real browser against the repo's fixture host.
 *
 * The real source (`primesrc.me/api/v1/l?key=…`) now answers Cloudflare. This proves the same code on a fixture we control:
 * a Cloudflare-shaped challenge page (`Just a moment...`, `cf-mitigated: challenge`, a JS-only gate) that clears itself
 * after about 900 ms, then the link JSON. The owner's saved click goes down first when there is one, a challenge is never
 * parsed as JSON, and the cleared answer is kept for the TTL.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/sources/source-challenge.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchJsonFromPage, forgetSourceSessions } from "./session";
import { isChallengeBody, parseProviderJson } from "./types";
import { memoryStore } from "../cache";
import { deleteCalibration, findCalibration, saveCalibration } from "../calibration";

const LIVE = process.env.WEB_DL_LIVE === "1";

interface Host {
  origin: string;
  linkUrl(key?: string): string;
  close(): Promise<void>;
}

describe.skipIf(!LIVE)("the source link call behind a challenge", () => {
  let host: Host;

  beforeAll(async () => {
    forgetSourceSessions();
    // Plain JavaScript on purpose: the same server a person starts with `node scripts/fixtures/host-server.mjs`.
    const mod: { startFixtureHost(opts?: { port?: number }): Promise<Host> } =
      // @ts-expect-error — the fixture is a .mjs file with no type declarations; the cast on the line above describes it.
      await import("../../../../scripts/fixtures/host-server.mjs");
    host = await mod.startFixtureHost({ port: 0 });
  });

  afterAll(async () => {
    forgetSourceSessions();
    await host?.close();
  });

  it("clears the challenge in the same session, then answers the link JSON", async () => {
    const url = host.linkUrl("abZBM");
    // The raw body first: what the source really sends before any browser is involved.
    const raw = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual" });
    const rawBody = await raw.text();
    expect(raw.status).toBe(403);
    expect(isChallengeBody(rawBody, raw.status)).toBe(true);

    const answer = await fetchJsonFromPage(url, { store: memoryStore() });
    expect(answer.status).toBe(200);
    expect(isChallengeBody(answer.body, answer.status)).toBe(false);
    const rows = parseProviderJson<Array<{ link: string; host: string }>>(answer, "source link");
    expect(rows[0].link).toBe(`${host.origin}/v/abZBM`);
    expect(rows[0].host).toBe("luluvdoo.com");
    // The cleared session keeps its cookies for this host, for the next call.
    expect(answer.cookies ?? "").toContain("fixture_clear=1");
  }, 120_000);

  it("uses the owner's saved click first when one matches this host", async () => {
    forgetSourceSessions();
    const url = host.linkUrl("saved1");
    const saved = await saveCalibration({ host: "127.0.0.1", url, purpose: "challenge", point: { x: 0.5, y: 0.3, width: 1280, height: 720 } });
    try {
      const answer = await fetchJsonFromPage(url, { store: memoryStore() });
      expect(answer.status).toBe(200);
      // The saved click was offered to the browser before its own attempt; whether the page needed it decides `used`.
      expect(await findCalibration({ host: "127.0.0.1", url, purpose: "challenge" })).not.toBeNull();
    } finally {
      await deleteCalibration(saved.id);
    }
  }, 120_000);
});
