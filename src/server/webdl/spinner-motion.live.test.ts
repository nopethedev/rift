/**
 * The spinner's motion, on the real engine: a loading icon first, the tick box seconds later.
 *
 * Two pages the owner met: the box arrives while the browser is still watching the spinner (5 s), and the box arrives after
 * the browser's first fixed look (12 s). A fixed wait or a spent click budget catches neither; the motion reading catches
 * both. The same run proves the pointer really moved, because a movement loop that does nothing must not pass again.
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
  close(): Promise<void>;
}

describe.skipIf(!LIVE)("the spinner's motion is what starts the click", () => {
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
        `${info?.moves ?? 0} pointer move(s) · note: ${info?.note}`,
    );
    return info;
  };

  it(
    "clicks the box that arrives after the first look, because the spinner stopped",
    async () => {
      // The fixture picks its gate from the key: `later…` is the page whose box mounts at 12 s.
      const capture = await run(host.laterLinkUrl("later-motion1"));
      const info = report("spinner later", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.kind).toBe("widget");
      expect(info.how).toBe("click");
      expect(info.motion).not.toBe("unknown");
      // The row says the stop was the signal, not a timer.
      expect(info.note).toMatch(/the spinner stopped moving/);
      // The impatient hand really moved on the page.
      expect(info.moves ?? 0).toBeGreaterThanOrEqual(5);
      expect(capture.json[0]?.status).toBe(200);
    },
    150_000,
  );

  it(
    "clicks the box that arrives while the self-clear wait runs",
    async () => {
      const capture = await run(host.lateLinkUrl("late-motion2"));
      const info = report("spinner late", capture);
      if (!info) throw new Error("the capture reported no challenge result");
      expect(info.kind).toBe("widget");
      expect(info.how).toBe("click");
      expect(info.motion).not.toBe("unknown");
      expect(info.moves ?? 0).toBeGreaterThanOrEqual(5);
      expect(capture.json[0]?.status).toBe(200);
    },
    150_000,
  );
});
