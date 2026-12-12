/**
 * `/admin/test` in a real browser: the self check one press runs on the owner's server.
 *
 * The two challenge checks are the point here: one page shows only a spinner (nothing to click), the other a real tick box.
 * Each check must name its case in plain words, so the page tells the two Cloudflare pages apart without a container log.
 *
 * Opt-in only (`WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/selfcheck.live.test.ts`): it starts real
 * browsers, downloads the fixture's 8 MB file and takes the whole six-minute cap when a check stalls.
 */
import { afterAll, describe, expect, it } from "vitest";
import { selfCheckView, selfCheckViewWithEnv, startSelfCheck, stopSelfCheck } from "./selfcheck";

const LIVE = process.env.WEB_DL_LIVE === "1";

describe.skipIf(!LIVE)("the /admin/test self check", () => {
  afterAll(() => {
    stopSelfCheck("the test ended");
  });

  it("runs every check and names both Cloudflare cases in plain words", async () => {
    const before = await selfCheckViewWithEnv();
    console.log(`[live] env nopecha: ${before.env?.nopecha}`);
    console.log(`[live] env box: ${before.env?.box}`);
    startSelfCheck();
    const end = Date.now() + 9 * 60_000;
    let view = selfCheckView();
    while (!view.finishedAt && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 2000));
      view = selfCheckView();
    }
    for (const r of view.results) console.log(`[live] ${r.ok ? "ok" : "FAIL"} ${r.name}: ${r.detail}`);
    expect(view.finishedAt).not.toBeNull();
    const self = view.results.find((r) => r.id === "self-challenge");
    const click = view.results.find((r) => r.id === "click-challenge");
    expect(self?.detail).toContain("challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after");
    expect(click?.detail).toContain("challenge: a tick box is on the page — the browser's humanizer clicked it");
    expect(view.results.filter((r) => !r.ok).map((r) => r.name)).toEqual([]);
  }, 900_000);
});
