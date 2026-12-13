/**
 * A live calibration session where the page moves under the admin: a spinner first, the tick box about 5 s later.
 *
 * The owner met this on the source page: he waited for the browser to click, and the box that arrived was never pressed.
 * The session must click it itself, with the same measured box, rounds and budget as a normal run, and the note must say
 * the browser did it because the box appeared late — never that a click of his was saved.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/calibrate-late-box.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { calibrationView, clickCalibration, startCalibration } from "./calibrate";

const LIVE = process.env.WEB_DL_LIVE === "1";

interface Host {
  origin: string;
  /** The source page that shows a spinner first and mounts its tick box about 5 s later, inside a cross-origin frame. */
  lateLinkUrl(key?: string): string;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!LIVE)("a live calibration on a tick box that arrives late", () => {
  let host: Host;

  beforeAll(async () => {
    // Plain JavaScript on purpose: the same server a person starts with `node scripts/fixtures/host-server.mjs`.
    const mod: { startFixtureHost(opts?: { port?: number }): Promise<Host> } =
      // @ts-expect-error — the fixture is a .mjs file with no type declarations; the cast on the line above describes it.
      await import("../../../scripts/fixtures/host-server.mjs");
    host = await mod.startFixtureHost({ port: 0 });
  });

  afterAll(async () => {
    await host?.close();
  });

  it(
    "clicks the late box itself, with no admin click, and says so in the note",
    async () => {
      const pageUrl = host.lateLinkUrl("late1");
      const opened = startCalibration({
        host: "source",
        pageUrl,
        purpose: "challenge",
        allowLocalHosts: true,
      });
      expect(opened.active).toBe(true);
      expect(opened.host).toBe("source");

      // No click is ever sent: the session has to finish on its own.
      let view = calibrationView();
      const end = Date.now() + 150_000;
      while (Date.now() < end && view.outcome === "running") {
        await sleep(1_000);
        view = calibrationView();
      }
      console.log(`[calibrate] ${view.outcome}: ${view.note}`);

      expect(view.outcome).not.toBe("running");
      // Nothing of the admin's went in, and the session is not a saved click of his.
      expect(view.clicked).toBe(false);
      expect(view.outcome).not.toBe("saved");
      expect(view.saved).toBeNull();
      // The page really cleared, on the browser's own click, and the note says why.
      expect(view.note).toMatch(/the browser clicked the tick box itself/);
      expect(view.note).toMatch(/appeared late/);
    },
    180_000,
  );

  it(
    "still clicks the late box when the admin's own click landed on the spinner",
    async () => {
      const pageUrl = host.lateLinkUrl("late2");
      const opened = startCalibration({
        host: "source",
        pageUrl,
        purpose: "challenge",
        allowLocalHosts: true,
      });
      expect(opened.active).toBe(true);

      // The owner's own run: he clicks the place he saved while the page still shows the spinner. That click lands on
      // nothing, and it must not stop the browser from clicking the box that arrives.
      await sleep(2_000);
      if (calibrationView().outcome === "running") {
        clickCalibration({ x: 0.5, y: 0.4, width: 1280, height: 720 });
      }

      let view = calibrationView();
      const end = Date.now() + 150_000;
      while (Date.now() < end && view.outcome === "running") {
        await sleep(1_000);
        view = calibrationView();
      }
      console.log(`[calibrate] ${view.outcome}: ${view.note}`);

      expect(view.outcome).not.toBe("running");
      // The browser's click cleared it, so the point he clicked into the spinner is not saved as the calibration.
      expect(view.outcome).not.toBe("saved");
      expect(view.saved).toBeNull();
      expect(view.note).toMatch(/the browser clicked the tick box itself/);
    },
    180_000,
  );
});
