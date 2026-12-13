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
  /** A challenge whose box sits in a frame drawn at 0.5 times (`scaled1`) or 2 times (`scaled2`). */
  scaledLinkUrl(key?: string): string;
  /** A video host page whose first answer is a 403 with a tick box, then the normal page. */
  blockLinkUrl(key?: string): string;
  /** A source endpoint whose box ignores the first presses, so only the retry and the reload can clear it. */
  deadWidgetLinkUrl(key?: string): string;
  /** A box that ignores every short press, and ticks on a Space press or a long hold. */
  stubbornWidgetLinkUrl(key?: string): string;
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

  // A video host page: no endpoint, so the page itself is captured, and its block is handled before the extraction.
  const runPage = (url: string) =>
    capturePage({
      pageUrl: url,
      host: "fixture",
      timeoutMs: 90_000,
      attempts: 1,
      settleMs: 800,
      headless: true,
    });

  const report = (label: string, capture: Awaited<ReturnType<typeof capturePage>>) => {
    const info = capture.challengeInfo;
    console.log(
      `[${label}] kind ${info?.kind} · ${info?.how} in ${info?.seconds} s · motion ${info?.motion} · ` +
        `${info?.clicks ?? 0} click(s) · summary: ${info?.summary}\n` +
        `  aim: ${JSON.stringify(info?.aim)}\n  log: ${capture.log.slice(-6).join(" | ")}`,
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

  it(
    "clicks the box in a frame drawn at half size and at double size",
    async () => {
      // The coordinate space the owner's miss looked like: the frame's page rect is not its own layout size, so a point
      // measured inside it has to be mapped through the frame's scale. Both scales must land on the box.
      for (const key of ["scaled1", "scaled2"]) {
        const capture = await runPage(host.scaledLinkUrl(key));
        const info = report(`scaled ${key}`, capture);
        if (!info) throw new Error("the capture reported no challenge result");
        expect(info.how).toBe("click");
        expect(info.clicks ?? 0).toBeGreaterThanOrEqual(1);
        // The page itself named the challenge under the aim point: the click did not fall on page chrome.
        expect(info.aim?.onWidget).toBe(true);
        expect(String(info.aim?.under ?? "")).toMatch(/iframe|tick/i);
        expect(info.summary).toMatch(/curved move onto the box/);
        // The page cleared, so its own script saw the click on the box.
        expect(capture.html ?? "").toContain("/file/");
      }
    },
    240_000,
  );

  it(
    "keeps pressing past one click budget, and reloads when the box ignores the presses",
    async () => {
      // `dw`: the first presses do nothing. One budget of a few seconds ends unchecked, so the retry path runs; after a
      // few failed budgets the page is reloaded and the challenge starts again with a fresh counter.
      const capture = await capturePage({
        pageUrl: host.deadWidgetLinkUrl("dw-retry1"),
        host: "source",
        json: [host.deadWidgetLinkUrl("dw-retry1")],
        strategies: ["navigate"],
        timeoutMs: 150_000,
        deadlineMs: 150_000,
        // Five seconds per budget: two presses are ignored, so the first budget ends unchecked, the retry runs, and a
        // second failed budget makes the run reload the page and start the challenge again.
        challengeClickMs: 5_000,
        challengeOuterMs: 150_000,
        attempts: 1,
        settleMs: 800,
        headless: true,
      });
      const info = report("dead widget", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.how).toBe("click");
      // More than one budget was spent: a run that gives up after the first budget cannot clear this page.
      expect(info.clicks ?? 0).toBeGreaterThanOrEqual(3);
      // The reload path ran: the counter lives in a cookie, so it survives the reload and the row admits it.
      expect(info.summary).toMatch(/the page was reloaded 1 time\(s\) to start the challenge again/);
      const log = capture.log.join("\n");
      // The budget before it ended unchecked and the next round started, which is the retry the row shortens to one line.
      expect(log).toMatch(/the box is still unchecked after \d+ click\(s\); the next round starts/);
      expect(log).toMatch(/reloading the page to start the challenge again/);
      expect(capture.json[0]?.status).toBe(200);
    },
    240_000,
  );

  it(
    "clears a 403 with a tick box before the page is read",
    async () => {
      // A video host page whose first answer is a block: the challenge handler runs first, and the file link is only read
      // once it is clear. Every host uses this one path, so no adapter names the block.
      const capture = await runPage(host.blockLinkUrl("block-live1"));
      const info = report("403 then page", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.how).toBe("click");
      expect(info.clicks ?? 0).toBeGreaterThanOrEqual(1);
      expect(capture.log.join("\n")).toMatch(/the challenge handler runs before any extraction/);
      expect(capture.html ?? "").toContain("/file/block-live1.mp4");
    },
    150_000,
  );

  it(
    "reads the box back after each press and escalates until one ticks it",
    async () => {
      // The owner's last report: the aim is right and the box stays unchecked. This page refuses every short press (the
      // plain press, the frame press and the off-centre press); it ticks on a Space press after the box takes the focus.
      const capture = await run(host.stubbornWidgetLinkUrl("stubborn-live1"));
      const info = report("stubborn box", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      const log = capture.log.join("\n");
      expect(info.how).toBe("click");
      expect(info.checked).toBe(true);
      expect(info.escalation).toBe("space");
      // Each refused press is read back in the owner's words, and the winning step is named.
      expect(log).toMatch(/press 1: clicked 1 time, checkbox still unchecked, no token/);
      expect(log).toMatch(/after a click through the box's own frame/);
      expect(log).toMatch(/after a click 2 to 3 px off the centre inside the box/);
      expect(log).toMatch(/clicked \d+ times, the box is ticked/);
      expect(info.summary).toMatch(/after focus on the box and the Space key/);
      expect(capture.json[0]?.status).toBe(200);
    },
    240_000,
  );
});
