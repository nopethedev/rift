/**
 * The two Cloudflare pages the source endpoint can answer with, told apart by a real browser.
 *
 * 1. A spinner-only interstitial: no checkbox, no frame, nothing to click. The row says so in plain words while it waits,
 *    never opens the click card, and carries on when the page clears itself after about 8 s.
 * 2. A page with a real tick box: the click clears it, and the row says `a tick box is on the page`.
 *
 * The fixture host serves both on its own `/api/l` (see `scripts/fixtures/host-server.mjs`). Opt-in only:
 * `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/source-self-challenge.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { handoffFor } from "./handoff";
import { cancelHostDownload, startHostDownload } from "./manager";
import { deleteCalibration, saveCalibration } from "./calibration";
import { registerTestAdapter } from "./hosts";
import { forgetSourceSessions } from "./sources/session";
import { fixtureAdapter } from "./hosts/fixture";

const LIVE = process.env.WEB_DL_LIVE === "1";
/** The fixture's tick box, as a fraction of the 1280x720 frame. */
const TICK = { x: 614 / 1280, y: 344 / 720, width: 1280, height: 720 };
/** The words the row must show for a page that only resolves itself. */
const SELF_NOTE = "challenge: waiting for cloudflare to clear itself (no checkbox on the page)";
/** The words the row must show for a page with something to click. */
const WIDGET_NOTE = "challenge: a tick box is on the page";
/** The words the row must show while a spinner page is still looking for a tick box. */
const WATCH_NOTE = "challenge: no tick box yet, the spinner page is still checking — watching";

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

describe.skipIf(!LIVE)("a spinner-only interstitial and a tick box, on the source endpoint", () => {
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

  it("waits out a spinner-only page, asks for no click, and carries on", async () => {
    const job = await startHostDownload({ source: { key: "self1" }, allowLocalHosts: true, name: "spinner challenge" });
    expect(job.status).toBe("metadata");

    // 1. The row says which page it is, in plain words, while it still waits.
    let namedWhileWaiting = "";
    const naming = await until(
      "row names the spinner",
      async () => {
        const row = await db.download.findUnique({ where: { id: job.id } });
        // The source note is written when the call ends; this one arrives while the wait still runs.
        if ((row?.note ?? "").startsWith("challenge: ")) namedWhileWaiting = row?.note ?? "";
        return row;
      },
      (r) => (r?.note ?? "").includes(SELF_NOTE),
      45_000,
    );
    console.log(`[live] spinner row: ${namedWhileWaiting || naming?.note}`);
    // The first sentence names the spinner page; the wait then says in plain words that it is still looking for a box.
    expect(namedWhileWaiting).toMatch(
      /^(challenge: waiting for cloudflare to clear itself \(no checkbox on the page\)|challenge: no tick box yet, the spinner page is still checking — watching)$/,
    );
    const watching = await until(
      "row says it is still watching for a tick box",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => (r?.note ?? "").includes(WATCH_NOTE),
      45_000,
    );
    console.log(`[live] spinner row while watching: ${watching?.note}`);
    // 2. There is nothing to click, so no waiting card is opened for it.
    expect(handoffFor(job.id)).toBeNull();

    // 3. The page cleared itself, the endpoint was asked again, and the row moved to the host page.
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/self1` || r?.status === "downloading" || r?.status === "imported",
      180_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");
    const row = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] spinner row after the page cleared: ${row?.note}`);
    expect(row?.note ?? "").toContain(`${SELF_NOTE} — cleared after`);
    // NopeCHA is for the other captchas: on this endpoint the humanizer has the job, and the row says so.
    expect(row?.note ?? "").toContain("nopecha: not used here (the cloudflare challenge here is handled by the browser's humanizer)");
    expect(handoffFor(job.id)).toBeNull();
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("still clicks a page with a real tick box, and the row says so", async () => {
    // A saved click, as the owner would leave one: the automatic path clicks the tick box and the row names the case.
    const saved = await saveCalibration({
      host: "127.0.0.1",
      url: `${host.origin}/api/l?key=gate2`,
      purpose: "challenge",
      point: TICK,
    });
    forgetSourceSessions();
    const job = await startHostDownload({ source: { key: "gate2" }, allowLocalHosts: true, name: "tick box challenge" });
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/gate2` || r?.status === "downloading" || r?.status === "imported",
      240_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");
    const row = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] tick box row: ${row?.note}`);
    expect(row?.note ?? "").toContain(`${WIDGET_NOTE} — the browser's humanizer clicked it`);
    await deleteCalibration(saved.id);
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("clicks the tick box that appears on the spinner page seconds later, inside its own frame", async () => {
    // The page the owner met on his own box: a spinner with no widget first, the Turnstile box mounted after about 5 s
    // inside a cross-origin frame. The row must not settle on "no widget" and wait forever: it clicks the box when it
    // appears, at page coordinates taken through the frame, and the page clears.
    forgetSourceSessions();
    const job = await startHostDownload({ source: { key: "late1" }, allowLocalHosts: true, name: "late tick box challenge" });
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/late1` || r?.status === "downloading" || r?.status === "imported",
      240_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");
    const row = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] late tick box row: ${row?.note}`);
    // The box was on the page by the time the browser looked, so it is named as a tick-box page, and it was clicked.
    expect(row?.note ?? "").toContain("challenge: a tick box is on the page — the browser's humanizer clicked it");
    expect(row?.note ?? "").toContain("cleared after");
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("keeps looking after the first look, and clicks a box that arrives later", async () => {
    // Same page, but the box is mounted after the browser's first look. A wait that decides "no widget" once and settles
    // never clicks it: this is the bug the owner saw. The row must say the box appeared, then that it was clicked.
    forgetSourceSessions();
    const job = await startHostDownload({ source: { key: "later1" }, allowLocalHosts: true, name: "late arrived box" });
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/later1` || r?.status === "downloading" || r?.status === "imported",
      240_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");
    const row = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] late arrived row: ${row?.note}`);
    expect(row?.note ?? "").toContain(
      "challenge: the tick box appeared on the spinner page — the browser's humanizer clicked it",
    );
    expect(row?.note ?? "").toContain("cleared after");
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);

  it("keeps clicking, and a second round clears a page that ignored the first one", async () => {
    forgetSourceSessions();
    const job = await startHostDownload({ source: { key: "round2" }, allowLocalHosts: true, name: "two round challenge" });
    const moved = await until(
      "row reaches the host page",
      () => db.download.findUnique({ where: { id: job.id } }),
      (r) => r?.magnet === `webdl:${host.origin}/v/round2` || r?.status === "downloading" || r?.status === "imported",
      240_000,
    );
    expect(["metadata", "downloading", "queued", "completed", "imported"]).toContain(moved?.status ?? "");
    const row = await db.download.findUnique({ where: { id: job.id } });
    console.log(`[live] two-round row: ${row?.note}`);
    // The first round's clicks did nothing on this page; the humanizer moved around, waited, and clicked again.
    expect(row?.note ?? "").toContain(`${WIDGET_NOTE} — the browser's humanizer clicked it`);
    expect(row?.note ?? "").toMatch(/in 2 round\(s\), cleared after/);
    await cancelHostDownload(job.id, { deleteFiles: true }).catch(() => {});
  }, 400_000);
});
