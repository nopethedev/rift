/**
 * A download row that starts from a source key, meets the source's Cloudflare challenge, and carries on by itself.
 *
 * The real source (`primesrc.me/api/v1/l?key=…`) sits behind Cloudflare. The fixture host answers the same call with a
 * challenge whose tick box clears only on a click. The owner's words are the point of this test: the browser's own
 * humanizer puts the pointer in random spots, moves about, clicks the tick box a few times, moves again and watches, and
 * the row says so. No waiting card is opened, because the browser cleared the page on its own.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/source-row.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { deleteCalibration, saveCalibration } from "./calibration";
import { handoffFor } from "./handoff";
import { cancelHostDownload, startHostDownload } from "./manager";
import { registerTestAdapter } from "./hosts";
import { forgetSourceSessions } from "./sources/session";
import { fixtureAdapter } from "./hosts/fixture";

const LIVE = process.env.WEB_DL_LIVE === "1";

interface Host {
  origin: string;
  close(): Promise<void>;
}

/** Wait for a value to satisfy a predicate; fails with the last value and the label when time runs out. */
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

describe.skipIf(!LIVE)("a row that starts from a source key", () => {
  let host: Host;
  let unregister: () => void;
  let previousSource: string | undefined;

  beforeAll(async () => {
    const mod: { startFixtureHost(opts?: { media?: string }): Promise<Host> } =
      // @ts-expect-error — the fixture is a .mjs file with no type declarations; the cast on the line above describes it.
      await import("../../../../scripts/fixtures/host-server.mjs");
    host = await mod.startFixtureHost({ media: "video" });
    unregister = registerTestAdapter(fixtureAdapter);
    await db.calibration.deleteMany({ where: { host: "127.0.0.1", pattern: "127.0.0.1/api/*" } });
    previousSource = process.env.WEB_DL_SOURCE_URL;
    // The source API is the fixture's own: `${origin}/api` + `/l?key=…`, the same shape as the real base.
    process.env.WEB_DL_SOURCE_URL = `${host.origin}/api`;
  }, 180_000);

  afterAll(async () => {
    if (previousSource === undefined) delete process.env.WEB_DL_SOURCE_URL;
    else process.env.WEB_DL_SOURCE_URL = previousSource;
    unregister?.();
    await host?.close();
  });

  it("clears the tick box with its own humanizer and carries on to the host page", async () => {
    forgetSourceSessions();
    const job = await startHostDownload({ source: { key: "gate1" }, allowLocalHosts: true, name: "source row" });
    expect(job.status).toBe("metadata");

    // 1. The row names the page while it works on it.
    const naming = await until(
      "row names the challenge",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => (r?.note ?? "").includes("challenge: "),
      45_000,
    );
    console.log(`[live] source row while working: ${naming?.note}`);

    // 2. The browser clicked its way through, so the source list was parsed and the job moved to the host page.
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/gate1` || r?.status === "downloading" || r?.status === "imported",
      240_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");

    // 3. Nobody was asked to click: the browser's humanizer did it, and the row says so in plain words.
    const row = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] source row: ${row?.note}`);
    expect(handoffFor(job.id)).toBeNull();
    expect(row?.note ?? "").toContain("challenge: a tick box is on the page — the browser's humanizer clicked it");
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("clears a box its own humanizer cannot find, with the saved source click, and carries on", async () => {
    forgetSourceSessions();
    const key = "manual1";
    // The owner's point on the source page: the box sits at 50 % across and 40 % down. It is saved under `source`, so no
    // host row can ever pick it up.
    const saved = await saveCalibration({
      host: "source",
      url: `${host.origin}/api/l?key=${key}`,
      purpose: "challenge",
      point: { x: 0.5, y: 0.4, width: 1280, height: 720 },
    });
    let job = "";
    try {
      const started = await startHostDownload({ source: { key }, allowLocalHosts: true, name: "source row by hand" });
      job = started.id;
      const moved = await until(
        "row reaches the host page",
        () => db.download.findUnique({ where: { id: started.id } }),
        (r) => r?.magnet === `webdl:${host.origin}/v/${key}`,
        240_000,
      );
      // The row says the saved source click ran and the page cleared, in one plain line.
      expect(moved?.note ?? "").toContain("used the saved source click: the page cleared");
    } finally {
      if (job) await cancelHostDownload(job, { deleteFiles: true }).catch(() => {});
      await deleteCalibration(saved.id);
    }
  }, 400_000);
});
