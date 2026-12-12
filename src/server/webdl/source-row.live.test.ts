/**
 * A download row that starts from a source key, pauses on the source's challenge, and carries on after the owner's click.
 *
 * The real source (`primesrc.me/api/v1/l?key=…`) sits behind Cloudflare. The fixture host answers the same call with a
 * challenge that clears ONLY on a click in its tick box, so this proves the whole row: the row goes `waiting`, the frame
 * arrives, the forwarded click goes into that page, the source list is parsed, and the job moves on to the host page. A
 * second job then uses the saved click and never waits.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/source-row.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { handoffFor } from "./handoff";
import { cancelHostDownload, startHostDownload } from "./manager";
import { deleteCalibration, findCalibration } from "./calibration";
import { registerTestAdapter } from "./hosts";
import { forgetSourceSessions } from "./sources/session";
import { FIXTURE_ID, fixtureAdapter } from "./hosts/fixture";

const LIVE = process.env.WEB_DL_LIVE === "1";
const TICK = { x: 614 / 1280, y: 344 / 720, width: 1280, height: 720 };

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
    // A clean start: a click left by an earlier run would let job one skip the wait it must prove.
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

  it("waits on the source challenge, takes the click, and carries on to the host page", async () => {
    const job = await startHostDownload({ source: { key: "gate1" }, allowLocalHosts: true, name: "source row" });
    expect(job.status).toBe("metadata");

    // 1. The row waits, with a frame the owner can tap.
    const waiting = await until("row waits", () => handoffFor(job.id), (v) => v?.state === "waiting");
    if (!waiting) throw new Error("the row never opened the waiting card");
    expect(waiting.host).toBe("127.0.0.1");
    expect(waiting.pageUrl).toContain("/api/l?key=gate1");
    expect((waiting.frame?.data ?? "").length).toBeGreaterThan(1000);
    const rowWaiting = await until(
      "row status waiting",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.status === "waiting",
    );
    expect(rowWaiting?.note).toContain("waiting for your click");

    // 2. The owner's click goes into that page, and the challenge clears.
    const { clickHandoff } = await import("./handoff");
    clickHandoff(job.id, TICK);
    await until("handoff cleared", () => handoffFor(job.id), (v) => v?.state === "cleared", 90_000);

    // 3. The source list was parsed and the job moved to the host page it names.
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/gate1` || r?.status === "downloading" || r?.status === "imported",
      180_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");

    // 4. The click is kept for the source host, under the page's own name, for the next job.
    const saved = await findCalibration({ host: "127.0.0.1", url: `${host.origin}/api/l?key=gate1`, purpose: "challenge" });
    expect(saved).not.toBeNull();
    expect(saved?.pattern).toBe("127.0.0.1/api/*");

    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("uses the saved click on the next job and never waits", async () => {
    // A fresh browser: the cleared cookies of job one are gone, so only the saved click can get past the challenge.
    forgetSourceSessions();
    const job = await startHostDownload({ source: { key: "gate2" }, allowLocalHosts: true, name: "source row two" });
    let sawWaiting = false;
    const row = await until(
      "second row moves on",
      async () => {
        const view = handoffFor(job.id);
        if (view?.state === "waiting") sawWaiting = true;
        return { view, row: await db.download.findUnique({ where: { id: job.id } }) };
      },
      ({ row }) => row?.magnet === `webdl:${host.origin}/v/gate2` || row?.status === "downloading" || row?.status === "imported",
      240_000,
    );
    expect(sawWaiting).toBe(false);
    // The note is written when the source answers: wait for it rather than race the row.
    const noted = await until(
      "row names the saved click",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => (r?.note ?? "").includes("used saved calibration for 127.0.0.1"),
      60_000,
    );
    // Clean up the click this test inherited, so a later run starts from nothing.
    const saved = await findCalibration({ host: "127.0.0.1", url: `${host.origin}/api/l?key=gate1`, purpose: "challenge" });
    if (saved) await deleteCalibration(saved.id);
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);
});
