/**
 * A source endpoint that answers `302` to the site root, where a click-only challenge waits.
 *
 * The owner's frame once showed `primesrc.me/` while the request was `/api/v1/l?key=…`. The fixture proves the fix with a
 * real headed browser: the endpoint sends the browser to the root, the root's challenge clears only on a click in its tick
 * box, the browser's humanizer clicks it, and the row asks the ENDPOINT again (never the root) and carries on to the host
 * page. The row note shows the endpoint with the key masked.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/source-endpoint.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { cancelHostDownload, startHostDownload } from "./manager";
import { deleteCalibration } from "./calibration";
import { registerTestAdapter } from "./hosts";
import { forgetSourceSessions } from "./sources/session";
import { fixtureAdapter } from "./hosts/fixture";

const LIVE = process.env.WEB_DL_LIVE === "1";

interface Host {
  origin: string;
  close(): Promise<void>;
}

async function until<T>(label: string, read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T;
  for (;;) {
    last = await read();
    if (ok(last)) return last;
    if (Date.now() > end) {
      const shown = JSON.stringify(last, (_k, v) => (typeof v === "bigint" ? String(v) : v));
      throw new Error(`${label}: no match in ${ms} ms; last value ${shown}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe.skipIf(!LIVE)("a source endpoint that redirects to the root", () => {
  let host: Host;
  let unregister: () => void;
  let previousSource: string | undefined;

  beforeAll(async () => {
    const mod: { startFixtureHost(opts?: { media?: string }): Promise<Host> } =
      // @ts-expect-error — the fixture is a .mjs file with no type declarations; the cast on the line above describes it.
      await import("../../../../scripts/fixtures/host-server.mjs");
    host = await mod.startFixtureHost({ media: "video" });
    unregister = registerTestAdapter(fixtureAdapter);
    await db.calibration.deleteMany({ where: { host: "127.0.0.1" } });
    previousSource = process.env.WEB_DL_SOURCE_URL;
    process.env.WEB_DL_SOURCE_URL = `${host.origin}/api`;
    forgetSourceSessions();
  }, 180_000);

  afterAll(async () => {
    if (previousSource === undefined) delete process.env.WEB_DL_SOURCE_URL;
    else process.env.WEB_DL_SOURCE_URL = previousSource;
    unregister?.();
    await host?.close();
  });

  it("keeps the endpoint through the root challenge, then continues to the host page", async () => {
    const job = await startHostDownload({ source: { key: "redir1" }, allowLocalHosts: true, name: "redirected endpoint" });
    expect(job.status).toBe("metadata");

    // 1. The row says which page it met, in plain words, while it works on it.
    const naming = await until(
      "row names the challenge",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => (r?.note ?? "").includes("challenge: "),
      45_000,
    );
    console.log(`[live] redirected endpoint row while working: ${naming?.note}`);

    // 2. The humanizer clicked the root's tick box, the endpoint answered JSON, and the job moved to the host page.
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/redir1` || r?.status === "downloading" || r?.status === "imported",
      240_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");

    // 3. The row note names the endpoint it really fetched, masked, so no browser is needed to see it.
    const noted = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] redirected endpoint row: ${noted?.note}`);
    expect(noted?.note ?? "").toContain(`source endpoint ${host.origin}/api/l?key=***`);
    expect(noted?.note ?? "").not.toContain("redir1");

    const saved = await db.calibration.findFirst({ where: { host: "127.0.0.1", purpose: "challenge" } });
    if (saved) await deleteCalibration(saved.id);
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);
});
