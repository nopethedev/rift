/**
 * The click cadence, on the real engine: a click every 5 s, each one after a curved move onto the box.
 *
 * Three pages the owner met, or needs to trust: a loading icon that never stops turning while the tick box is already
 * clickable (his own `/l` page, where the pointer circled and never pressed), a box that appears long after the first
 * look, and a page with no box at all, which must end with an honest row and no crash.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/spinner-motion.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capturePage } from "./engine";

const LIVE = process.env.WEB_DL_LIVE === "1";

interface Host {
  origin: string;
  /** A spinner page whose tick box mounts about 5 s later, inside a cross-origin frame. */
  lateLinkUrl(key?: string): string;
  /** The same page, with the box at 12 s: after the browser's first fixed look. */
  laterLinkUrl(key?: string): string;
  /** The owner's real shape: the loading icon never stops turning, and the tick box is clickable. */
  foreverSpinLinkUrl(key?: string): string;
  /** No tick box ever appears and the page never clears. */
  stuckLinkUrl(key?: string): string;
  close(): Promise<void>;
}

describe.skipIf(!LIVE)("one click every 5 s, each after a curved move onto the box", () => {
  let host: Host;

  beforeAll(async () => {
    const mod: { startFixtureHost(opts?: { port?: number }): Promise<Host> } =
      // @ts-expect-error — the fixture is a .mjs file with no type declarations; the cast above describes it.
      await import("../../../scripts/fixtures/host-server.mjs");
    host = await mod.startFixtureHost({ port: 0 });
  });

  afterAll(async () => {
    await host?.close();
  });

  const run = (url: string) =>
    capturePage({
      pageUrl: url,
      host: "source",
      json: [url],
      strategies: ["navigate"],
      timeoutMs: 70_000,
      deadlineMs: 70_000,
      challengeClickMs: 25_000,
      attempts: 1,
      settleMs: 800,
      headless: true,
    });

  const report = (label: string, capture: Awaited<ReturnType<typeof capturePage>>) => {
    const info = capture.challengeInfo;
    console.log(
      `[${label}] kind ${info?.kind} · ${info?.how} in ${info?.seconds} s · motion ${info?.motion} · ` +
        `${info?.clicks ?? 0} click(s) · summary: ${info?.summary}\n  log: ${capture.log.slice(-6).join(" | ")}`,
    );
    return info;
  };

  it(
    "clicks a tick box that sits under a spinner that never stops turning",
    async () => {
      // The owner's own page: the icon turns forever, and the box is already clickable. A wait for the icon to stop is
      // what made the pointer circle and never press.
      const capture = await run(host.foreverSpinLinkUrl("forever-spin1"));
      const info = report("spinner forever", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.kind).toBe("widget");
      expect(info.how).toBe("click");
      expect(info.clicks ?? 0).toBeGreaterThanOrEqual(1);
      expect(info.summary).toMatch(/curved move onto the box/);
      expect(info.summary).toMatch(/the box was measured/);
      expect(capture.json[0]?.status).toBe(200);
    },
    150_000,
  );

  it(
    "clicks the box that arrives after the first look",
    async () => {
      // The fixture picks its gate from the key: `later…` is the page whose box mounts at 12 s.
      const capture = await run(host.laterLinkUrl("later-motion1"));
      const info = report("spinner later", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.kind).toBe("widget");
      expect(info.how).toBe("click");
      // A click only went down once the box was on the page: the interval kept looking, and the row says when it
      // appeared. The first attempt found no box, so the click is not round one.
      expect(info.summary).toMatch(/curved move onto the box/);
      expect(info.summary).toMatch(/box in view from/);
      expect(info.rounds ?? 0).toBeGreaterThanOrEqual(2);
      expect(capture.json[0]?.status).toBe(200);
    },
    150_000,
  );

  it(
    "says in the row that nothing was clicked when no box ever appears",
    async () => {
      const capture = await run(host.stuckLinkUrl("stuck-nobox1"));
      const info = report("spinner stuck", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.how).toBe("unsolved");
      expect(info.clicks ?? 0).toBe(0);
      // The honest row: no box, no saved spot, the budget ended. No crash and no claim of a click.
      expect(info.summary).toMatch(/no click was placed/);
      expect(info.summary).toMatch(/the tick box was never found/);
      expect(info.summary).toMatch(/the click budget ended with no tick box found/);
      // A challenge page answers 403, never the link JSON.
      expect(capture.json[0]?.status).not.toBe(200);
    },
    150_000,
  );
});
