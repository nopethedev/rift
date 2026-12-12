/**
 * The whole video-host chain, end to end, against the repo's own fixture host and a real Camoufox browser.
 *
 * The real source and the real host domains sit behind Cloudflare, and the cloud IP here never passes it. This file proves
 * the same code on a host we control: a page that clears its "Checking your browser..." overlay by itself, a page that
 * never clears, a real 8 MB MP4 with ranged responses, a saved calibration that a later run applies, and a finished row.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/hosts/fixture.live.test.ts`.
 * Without WEB_DL_LIVE every test is skipped, so `npm test` stays green on CI, where there is no browser.
 * Database: SQLite (`DATABASE_URL` unset → `data/rift.db`); the calibration test needs the real table.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { capturePage } from "../engine";
import { resolveHostUrl } from "../resolve";
import { downloadFile } from "../transfer";
import { startHostDownload } from "../manager";
import { deleteCalibration, findCalibration, listCalibrations, saveCalibration } from "../calibration";
import { registerTestAdapter } from "./index";
import { FIXTURE_ID, fixtureAdapter } from "./fixture";

const LIVE = process.env.WEB_DL_LIVE === "1";
const ID = "abZBM";

interface FixtureHost {
  origin: string;
  port: number;
  media: string;
  fileBytes: number;
  sha256: string;
  requests: Array<{ method: string; path: string; at: number; range: string | null }>;
  pageUrl(id?: string, variant?: Record<string, string>): string;
  fileUrl(id?: string): string;
  blockedUrl(id?: string): string;
  sourceUrl(imdb?: string): string;
  close(): Promise<void>;
}

const sha256Of = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");

describe.skipIf(!LIVE)("fixture host: the whole chain in a real browser", () => {
  let host: FixtureHost;
  let unregister: () => void;
  let work: string;

  beforeAll(async () => {
    // Plain JavaScript on purpose: the same server a person can start with `node scripts/fixtures/host-server.mjs`.
    const mod: { startFixtureHost(opts?: { media?: string; fileBytes?: number }): Promise<FixtureHost> } =
      // @ts-expect-error — the fixture is a .mjs file with no type declarations; the cast on the line above describes it.
      await import("../../../../scripts/fixtures/host-server.mjs");
    host = await mod.startFixtureHost({ media: "video" });
    unregister = registerTestAdapter(fixtureAdapter);
    work = await mkdtemp(path.join(os.tmpdir(), "fixture-chain-"));
  }, 180_000);

  afterAll(async () => {
    unregister?.();
    await host?.close();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it(
    "resolves the fixture page, keeps a frame for the clearing page, and finishes a row with the right bytes",
    async () => {
      // 1. "Source lookup" and "pick the host": a real network answer names one server, and the adapter map accepts it.
      const answer = (await (await fetch(host.sourceUrl("tt0241527"))).json()) as { servers: Array<{ name: string; key: string }> };
      expect(answer.servers).toHaveLength(1);
      expect(answer.servers[0].name).toBe("Fixture");

      // 2. The browser opens the page, waits out "Checking your browser...", and the picture arrives.
      const frameUrls: string[] = [];
      const capture = await capturePage({
        pageUrl: host.pageUrl(ID),
        host: FIXTURE_ID,
        frames: true,
        onFrame: (f) => frameUrls.push(f.url),
        onFrameError: (why) => frameUrls.push(`error: ${why}`),
        timeoutMs: 40_000,
        settleMs: 1500,
      });
      expect(frameUrls.filter((f) => !f.startsWith("error:"))).not.toHaveLength(0);
      // The overlay clears itself after 900 ms. A fast run sees it gone before the first check, so the sidecar reports
      // "none"; a run that catches it reports "solved · itself". Either way no click was made.
      expect(["solved", "none"]).toContain(capture.challenge);
      expect(capture.challengeClicked ?? false).toBe(false);
      if (capture.challenge === "solved") expect(capture.challengeInfo?.how).toBe("itself");
      expect(capture.html).toContain("/file/");
      expect(capture.requests.some((r) => r.url.includes("/file/"))).toBe(true);

      // 3. The adapter picks the file out of what the page really asked for.
      const stream = fixtureAdapter.pick({
        pageUrl: host.pageUrl(ID),
        finalUrl: capture.finalUrl,
        html: capture.html,
        requests: capture.requests,
        userAgent: capture.userAgent,
        cookies: capture.cookies,
        challenge: capture.challenge,
      });
      expect(stream).not.toBeNull();
      expect(stream?.url).toBe(host.fileUrl(ID));

      // 4. One row, through the manager: download, ranged segments, probe, the database row.
      const view = await startHostDownload({ stream: stream!, name: `Fixture chain ${Date.now()}` });
      const deadline = Date.now() + 180_000;
      let row = await db.download.findUnique({ where: { id: view.id } });
      while (row && !["completed", "imported", "error"].includes(row.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        row = await db.download.findUnique({ where: { id: view.id } });
      }
      // `imported` is a finished row too: the file was moved into the library after the transfer.
      expect(["completed", "imported"], row?.error ?? "").toContain(row?.status);
      expect(Number(row?.size)).toBe(host.fileBytes);

      // 5. The bytes on disk are the fixture's bytes: any misplaced range would break this hash.
      const finished = await readFile(row!.savePath);
      expect(finished.length).toBe(host.fileBytes);
      expect(sha256Of(finished)).toBe(host.sha256);
      await db.download.delete({ where: { id: view.id } }).catch(() => {});
      await rm(path.dirname(row!.savePath), { recursive: true, force: true }).catch(() => {});
      console.log(`[fixture] row ${view.id}: ${finished.length} bytes, sha256 ${host.sha256.slice(0, 16)}…, status ${row?.status}`);
    },
    240_000,
  );

  it(
    "a Range request returns the right bytes at the right offset",
    async () => {
      const offset = Math.floor(host.fileBytes * 0.6);
      const answer = await fetch(host.fileUrl(ID), { headers: { Range: `bytes=${offset}-${offset + 9}` } });
      expect(answer.status).toBe(206);
      expect(answer.headers.get("content-range")).toBe(`bytes ${offset}-${offset + 9}/${host.fileBytes}`);
      const ten = Buffer.from(await answer.arrayBuffer());
      expect(ten).toHaveLength(10);

      // Disk write through the transfer's own ranged path, then compare the same window of the finished file.
      const temp = path.join(work, "seek.part");
      const final = path.join(work, "seek.mp4");
      const result = await downloadFile({
        url: host.fileUrl(ID),
        headers: { Referer: host.pageUrl(ID) },
        temp,
        final,
        connections: 4,
        probe: true,
      });
      expect(result.bytes).toBe(host.fileBytes);
      expect(result.requests.filter((r) => r.status === 206).length).toBeGreaterThan(1);
      const sought = await fetch(host.fileUrl(ID), { headers: { Range: `bytes=${offset}-${offset + 9}` } });
      const wanted = Buffer.from(await sought.arrayBuffer());
      const onDisk = await readFile(final);
      expect(onDisk.subarray(offset, offset + 10)).toEqual(wanted);
      expect(sha256Of(onDisk)).toBe(host.sha256);
      console.log(`[fixture] seek at ${offset}: ${result.requests.length} request(s), ${result.requests.filter((r) => r.status === 206).length} of them 206`);
    },
    180_000,
  );

  it(
    "the page that never clears ends with an unsolved challenge inside the budget",
    async () => {
      const started = Date.now();
      const capture = await capturePage({
        pageUrl: host.blockedUrl(ID),
        host: FIXTURE_ID,
        // One attempt, 30 s: the sidecar runs its whole click budget and gives up on its own, no second browser.
        timeoutMs: 30_000,
        attempts: 1,
        settleMs: 800,
      });
      const seconds = (Date.now() - started) / 1000;
      expect(capture.challenge).toBe("unsolved");
      expect(capture.challengeInfo?.how).toBe("unsolved");
      expect(capture.requests.some((r) => r.url.includes("/file/"))).toBe(false);
      // The budget is respected: one attempt, its own click budget, and no second browser.
      expect(seconds).toBeLessThan(90);
      expect(capture.challengeInfo?.seconds).toBeGreaterThan(4);
      expect(capture.log.some((line) => /challenge/i.test(line))).toBe(true);
      console.log(`[fixture] blocked page: ${capture.challenge} after ${seconds.toFixed(1)} s (${capture.challengeInfo?.seconds}s budget)`);
    },
    120_000,
  );

  it(
    "a saved calibration is written per host, and a later run names it and succeeds",
    async () => {
      const gateUrl = host.pageUrl(ID, { gate: "1" });

      // 1. The automatic search misses: the gate page has no marker to click and asks for no file on its own.
      const automatic = await capturePage({ pageUrl: gateUrl, host: FIXTURE_ID, timeoutMs: 12_000, attempts: 1, settleMs: 1200 });
      const missed = fixtureAdapter.pick({
        pageUrl: gateUrl,
        finalUrl: automatic.finalUrl,
        html: automatic.html,
        requests: automatic.requests,
        userAgent: automatic.userAgent,
        cookies: automatic.cookies,
        challenge: automatic.challenge,
      });
      expect(missed).toBeNull();

      // 2. The click the owner makes on the frame, at 10% / 20%, really opens the player in a live browser.
      const clicked = await capturePage({
        pageUrl: gateUrl,
        host: FIXTURE_ID,
        timeoutMs: 25_000,
        attempts: 1,
        settleMs: 1200,
        calibration: { x: 0.1, y: 0.2, purpose: "extract" },
      });
      expect(clicked.calibrationUsed).toBe("extract");
      expect(clicked.requests.some((r) => r.url.includes("/file/"))).toBe(true);

      // 3. The row: saved per host, found by host and page, not found for another host.
      const row = await saveCalibration({ host: FIXTURE_ID, url: gateUrl, purpose: "extract", point: { x: 0.1, y: 0.2, width: 1280, height: 720 } });
      expect(row.host).toBe(FIXTURE_ID);
      expect(row.domain).toBe(new URL(gateUrl).hostname);
      expect(row.purpose).toBe("extract");
      expect((await listCalibrations(FIXTURE_ID)).map((c) => c.id)).toContain(row.id);
      expect(await findCalibration({ host: "another-host", url: gateUrl, purpose: "extract" })).toBeNull();

      // 4. A second run applies it: the note names the saved click and the stream is found.
      const again = await resolveHostUrl(gateUrl, { allowLocalHosts: true, timeoutMs: 25_000 });
      expect(again.capture.calibrationUsed).toBe("extract");
      expect(again.stream.url).toBe(host.fileUrl(ID));
      expect(again.stream.notes.some((n) => n.includes("used saved calibration for 127.0.0.1"))).toBe(true);
      const used = await listCalibrations(FIXTURE_ID);
      expect(used.find((c) => c.id === row.id)?.uses).toBe(1);
      console.log(`[fixture] calibration ${row.id}: ${row.domain}, used ${used.find((c) => c.id === row.id)?.uses} time(s)`);

      await deleteCalibration(row.id);
    },
    240_000,
  );
});

describe.skipIf(!LIVE)("fixture host: the served file", () => {
  it("is a real video the transfer's probe accepts", async () => {
    const mod: { startFixtureHost(opts?: { media?: string }): Promise<FixtureHost> } =
      // @ts-expect-error — plain .mjs fixture, no declarations.
      await import("../../../../scripts/fixtures/host-server.mjs");
    const host: FixtureHost = await mod.startFixtureHost({ media: "video" });
    try {
      expect(host.media).toBe("video");
      const head = Buffer.from(await (await fetch(host.fileUrl(ID), { headers: { Range: "bytes=0-31" } })).arrayBuffer());
      expect(head.subarray(4, 8).toString("ascii")).toBe("ftyp");
    } finally {
      await host.close();
    }
  }, 180_000);
});
