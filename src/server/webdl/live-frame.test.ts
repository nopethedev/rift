/**
 * The watch on a host row: live frames while the browser picks the host, and the one sentence a row ends with.
 *
 * The owner could not see the browser unless a challenge was stuck, and a challenge failure left him with no place to go.
 * These tests keep the frames flowing during the resolve, the frame files inside the job's own temp folder, and the row
 * error pointing at Calibrations.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveHostUrl } from "./resolve";
import { frameFileFor, frameMetaFileFor, rowErrorText, stderrTailOf, tempDirFor } from "./manager";
import { removeJobTemp } from "./cleanup";
import { memoryStore } from "./cache";
import { voeFixture } from "./fixtures";
import { forgetDomains } from "./domains";

const ROOT = path.join(process.cwd(), "scripts");

/** The server asks for frames on every real resolve, and forwards each one. */
describe("live frames during a resolve", () => {
  it("asks the sidecar for frames and hands each one to the row", async () => {
    forgetDomains();
    const f = voeFixture();
    let asked: { frames?: boolean; onFrame?: (frame: { data: string; url: string }) => void } = {};
    const seen: Array<{ data: string; url: string }> = [];
    const { stream } = await resolveHostUrl("https://voe.sx/e/fixture1", {
      store: memoryStore(),
      frames: true,
      onFrame: (frame) => seen.push(frame),
      // The session factory receives the options the engine would run with, so this reads exactly what a real job sends.
      session: (options) => {
        asked = options;
        options.onFrame?.({ data: "FRAME1", url: f.pageUrl });
        return {
          result: Promise.resolve({
            finalUrl: f.pageUrl,
            title: f.title,
            html: f.html,
            requests: f.requests,
            userAgent: f.userAgent,
            cookies: f.cookies,
            challenge: "solved",
            log: [],
            json: [],
          }),
          click: () => {},
          stop: () => {},
        };
      },
      fetchImpl: (async () => new Response("#EXTM3U\n", { status: 200 })) as typeof fetch,
    });
    expect(asked.frames).toBe(true);
    expect(typeof asked.onFrame).toBe("function");
    expect(seen).toEqual([{ data: "FRAME1", url: f.pageUrl }]);
    expect(stream.host).toBe("voe");
  });

  it("keeps the frame file with the job and deletes it with the job", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rift-frame-"));
    mkdirSync(tempDirFor(dir), { recursive: true });
    const id = "job-1";
    const frame = frameFileFor(dir, id);
    const meta = frameMetaFileFor(dir, id);
    writeFileSync(frame, Buffer.from("jpeg bytes"));
    writeFileSync(meta, JSON.stringify({ url: "https://voe.sx/e/x", at: 1 }));
    // Both live in the temp folder next to `<id>.part`, never in the library.
    expect(path.dirname(frame)).toBe(tempDirFor(dir));
    expect(readdirSync(tempDirFor(dir)).sort()).toEqual([`${id}.frame.jpg`, `${id}.frame.json`]);
    const temp = path.join(tempDirFor(dir), `${id}.part`);
    writeFileSync(temp, "partial");
    await removeJobTemp({ temp });
    expect(readdirSync(tempDirFor(dir))).toEqual([]);
  });
});

describe("the row error a challenge leaves", () => {
  it("ends with the place to fix it, and only for a challenge", () => {
    const challenge = rowErrorText("challenge: unsolved after 25.0 s: the page stayed behind a Cloudflare challenge.");
    expect(challenge.endsWith("open Calibrations to fix this host")).toBe(true);
    // One full stop before the sentence, never two.
    expect(challenge).not.toContain(".. ");
    expect(rowErrorText("challenge: unsolved after 25 s — no click came")).toContain("open Calibrations to fix this host");
    // A plain failure keeps its own words.
    expect(rowErrorText("Not enough free disk space (120 MB free).")).toBe("Not enough free disk space (120 MB free).");
    // Already said: never twice.
    expect(rowErrorText(challenge)).toBe(challenge);
  });

  it("keeps the last 20 stderr lines for the note", () => {
    const lines = Array.from({ length: 25 }, (_, i) => `err ${i + 1}`);
    expect(stderrTailOf({ ending: { stderr: lines } })?.split("\n")).toHaveLength(20);
    expect(stderrTailOf({ ending: { stderr: [] } })).toBeNull();
    expect(stderrTailOf(new Error("plain"))).toBeNull();
  });
});

/** The sidecar itself: the ring the owner must see, the watch during the source call, and the two start events. */
describe("the sidecar draws and reports", () => {
  const py = readFileSync(path.join(ROOT, "browser", "capture.py"), "utf8");

  it("draws a red ring of about 18 px radius and 3 px stroke around the pointer", () => {
    expect(py).toContain("POINTER_RADIUS = 18");
    expect(py).toContain("POINTER_STROKE = 3");
    expect(py).toContain("border:${S}px solid #ff2d2d");
    expect(py).toContain("border-radius:50%");
    expect(py).toContain("__riftPointerFlash");
  });

  it("watches the browser at about two frames a second, on the source call too", () => {
    expect(py).toContain("FRAME_INTERVAL_S = 0.5");
    // The API mode pumps frames as well: the source page is watched, not only a stuck challenge.
    const api = py.slice(py.indexOf("async def run_api_main"));
    expect(api).toContain("pump_frames(page");
    expect(api).toContain("install_pointer(page)");
  });

  it("loads the source embed page, clicks its play splash and records frames, iframes and requests", () => {
    const embed = py.slice(py.indexOf("async def run_embed_main"), py.indexOf("def start_command_reader"));
    expect(py).toContain("EMBED_WAIT_S = 5.0");
    expect(embed).toContain('page.locator(".spla")');
    expect(embed).toContain("page.frames");
    expect(embed).toContain("EMBED_IFRAMES_JS");
    expect(embed).toContain('"type": "embed"');
    expect(embed).toContain('page.on("request", on_request)');
    expect(py).toContain('if job.get("embed"):');
    // The engine reads the embed event, and the source provider sets the embed switch before the api fallback.
    const engine = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "engine.ts"), "utf8");
    expect(engine).toContain('case "embed"');
    expect(engine).toContain("embed?: boolean");
    const primesrc = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "sources", "primesrc.ts"), "utf8");
    expect(primesrc).toContain("embed: true");
    expect(primesrc).toContain("serverOrder");
  });

  it("opens the endpoint before an in-page fetch, never fetches from about:blank", () => {
    // A fetch from about:blank has no origin: the browser refuses it with "TypeError: Network error when attempting to
    // fetch resource." (status 0, no content type). The same-context strategy must open the endpoint first.
    expect(py).toContain("def same_origin(");
    const start = py.indexOf('elif name == "same-context":');
    expect(start).toBeGreaterThan(-1);
    const branch = py.slice(start, py.indexOf("worked, reason = judge_api_answer(data)", start));
    expect(branch).toContain("not same_origin(page.url, urls[0])");
    expect(branch).toContain("navigate_endpoint(page, urls[0], rng, api_deadline)");
    expect(branch).toContain("same_origin(page.url, urls[0])");
  });

  it("reads the pointer position from the page, never from a fixed spot", () => {
    // The ring is drawn from the position the browser reports. The old build put it back at 0.5 x 0.5 of the frame on
    // every screenshot, which is why it never moved.
    expect(py).toContain("window.__riftPointerGet");
    expect(py).toContain("async def pointer_report(page)");
    expect(py).toContain("found = await pointer_report(page)");
    expect(py).toContain("POINTER_POS: list[float | None] = [None, None]");
  });

  it("follows two moves at different coordinates", () => {
    // The script is run as it is, with a small DOM: the position it reports must be the last real move, and the ring must
    // sit there. A still picture is not a pointer.
    const source = py.slice(py.indexOf('POINTER_JS = """'), py.indexOf('""".replace("__R__"'));
    const script = source
      .slice(source.indexOf('"""') + 3)
      .replace("__R__", String(18))
      .replace("__S__", String(3));
    const listeners: Record<string, Array<(e: { clientX: number; clientY: number }) => void>> = {};
    const made: Array<{ style: Record<string, string> }> = [];
    const win = {
      addEventListener: (type: string, fn: (e: { clientX: number; clientY: number }) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame: (fn: () => void) => fn(),
    } as Record<string, unknown>;
    const doc = {
      body: { appendChild: () => {} },
      createElement: () => {
        const el = { style: {} as Record<string, string>, setAttribute: () => {} };
        made.push(el);
        return el;
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sidecar's own script, run as it is written there
    const run = new Function(
      "window",
      "document",
      "addEventListener",
      "setTimeout",
      "clearTimeout",
      "requestAnimationFrame",
      script,
    );
    run(win, doc, win.addEventListener, win.setTimeout, win.clearTimeout, win.requestAnimationFrame);

    const fire = (type: string, x: number, y: number) => (listeners[type] ?? []).forEach((fn) => fn({ clientX: x, clientY: y }));
    expect(win.__riftPointerGet).toBeTypeOf("function");
    // Before the first real move there is no pointer to draw.
    expect((win.__riftPointerGet as () => unknown)()).toBeNull();

    fire("mousemove", 100, 120);
    const first = (win.__riftPointerGet as () => [number, number] | null)();
    fire("mousemove", 640, 300);
    const second = (win.__riftPointerGet as () => [number, number] | null)();
    expect(first).toEqual([100, 120]);
    expect(second).toEqual([640, 300]);
    expect(second).not.toEqual(first);
    // The ring is drawn where the browser says the pointer is: the last two elements are the flash and the ring.
    const ring = made.at(-1)!;
    expect(ring.style.left).toBe("640px");
    expect(ring.style.top).toBe("300px");
    // A click reports the position too, and a scroll does not move the ring off the pointer.
    fire("pointermove", 200, 210);
    expect((win.__riftPointerGet as () => [number, number] | null)()).toEqual([200, 210]);
  });

  it("reports its display and the browser start before anything else can fail", () => {
    expect(py).toContain('"type": "start"');
    expect(py).toContain('"type": "browser"');
    expect(py).toContain("emit_start(headless)");
    // Five places start a browser: the host page, the source call, the catalogue page, the gos follow page, and the source embed page.
    expect(py.match(/emit_browser_started\(\)/g)?.length).toBe(6);
  });

  it("waits on a spinner-only challenge up to the full deadline and never reloads it", () => {
    expect(py).toContain('SPINNER_STILL = "still spinning when the budget ran out"');
    expect(py).toContain('SPINNER_SECOND = "the challenge passed, then a second check appeared and stayed up"');
    expect(py).toContain('SPINNER_BLOCKED = "the request was blocked by cloudflare"');
    expect(py).toContain("async def watch_spinner_clear");
    const solve = py.slice(py.indexOf("async def solve_challenge("));
    expect(solve).toContain("watch_spinner_clear(page, rng, deadline, started");
    expect(solve).toContain('if kind == "self" and time.monotonic() < deadline');
    // Still challenged: the endpoint is not asked again, because a reload restarts the challenge.
    const nav = py.slice(py.indexOf("async def navigate_endpoint("), py.indexOf("def judge_api_answer("));
    const unsolved = nav.indexOf('if state != "solved":');
    const solved = nav.indexOf("if looks_like_json(text):", unsolved);
    const goto = nav.indexOf("page.goto(target", solved);
    expect(unsolved).toBeGreaterThan(-1);
    expect(solved).toBeGreaterThan(unsolved);
    expect(goto).toBeGreaterThan(solved);
  });

  it("does not patch page DOM from init scripts (no unlockShadowRoot, attachShadow or turnstile.render hook)", () => {
    // Playwright's locators and querySelectorAll pierce closed shadow roots, so the finder needs no page hook.
    // Forcing closed shadow roots open or wrapping attachShadow/turnstile.render is visible to Cloudflare.
    expect(py).not.toContain("SHADOW_HOOK_JS");
    expect(py).not.toContain("TURNSTILE_HOOK_JS");
    expect(py).not.toContain("Element.prototype.attachShadow");
    expect(py).not.toContain("__riftShadowHook");
    expect(py).not.toContain("__riftTurnstileHook");
    expect(py).not.toContain('load_js_script("patches/unlockShadowRoot.js")');
    expect(py).not.toContain("install_shadow_hook(");
    expect(py).toContain("class RiftClickSolver(ClickSolver)");
    expect(py).toContain("self._prepare_called = True");
    expect(py).toContain("await checkbox_in_place(frame)");
    expect(py).toContain(`search_shadow_root_elements(framework, frame, 'input[type="checkbox"]', timeout=0.5)`);
    // A closed shadow root inside the challenge iframe is read through CDP, with no page hook.
    expect(py).toContain("async def cdp_checkbox_in_frame(frame)");
    expect(py).toContain('"DOM.getDocument", {"depth": -1, "pierce": True}');
    expect(py).toContain('"Runtime.callFunctionOn"');
    expect(py).toContain("async def widget_frames(page)");
    expect(py).toContain('raw_frames = (await widget_frames(page))[:4]');
    expect(py).toContain("async def frame_cdp_session(frame)");
  });

  it("asks playwright-captcha's ClickSolver for Turnstile and interstitial pages and respects the solver switches", () => {
    expect(py).toContain("def solver_off()");
    const off = py.slice(py.indexOf("def solver_off()"), py.indexOf("class _SolverLogHandler"));
    expect(off).toContain('"WEB_DL_SOLVER"');
    expect(off).toContain('"WEB_DL_CFSOLVE"');
    expect(py).toContain("from playwright_captcha import CaptchaType, FrameworkType");
    expect(py).toContain("from playwright_captcha import ClickSolver");
    expect(py).toContain("CaptchaType.CLOUDFLARE_TURNSTILE");
    expect(py).toContain("CaptchaType.CLOUDFLARE_INTERSTITIAL");
    expect(py).toContain("FrameworkType.PATCHRIGHT if BROWSER_KIND[0] == \"patchright\" else FrameworkType.PLAYWRIGHT");
    expect(py).toContain("async with Solver(framework=framework, page=page, max_attempts=1, attempt_delay=1) as solver:");
    expect(py).toContain("checkbox_click_attempts=1");
    expect(py).not.toContain("checkbox_click_attempts=2");
    expect(py).toContain("solver.solve_captcha(");
    const api = py.slice(py.indexOf("async def run_api_main"));
    expect(api).toContain("prepare_click_solver(page)");
    expect(api).toContain("open_solver_context(launch, profile_dir, api_context)");
    expect(api).toContain("log_solver_browser(page, launch, profile_dir)");
    const solve = py.slice(py.indexOf("async def solve_challenge("));
    expect(solve).toContain("if await challenge_present(page):");
    expect(solve).not.toContain("if await challenge_present(page) and not await has_clearance(page):");
    expect(solve).toContain("await click_solve(page, deadline)");
    expect(solve).toContain("solver_off()");
    expect(solve).not.toContain("ezsolver.solve");
    // The click solver runs after the saved/live click paths and before the spinner wait, so a failed click still
    // falls back to the saved click and the owner's own click card.
    expect(solve.indexOf("await click_solve(page, deadline)")).toBeLessThan(solve.indexOf("watch_spinner_clear(page, rng, deadline, started"));
    // Patchright's evaluate must run in the page's main world, and its init scripts go through CDP.
    expect(py).toContain("def patchright_main_world() -> None:");
    expect(py).toContain("Page.addScriptToEvaluateOnNewDocument");
  });

  it("clicks the tick box once per challenge, only while the checkbox is shown, and stops on a respawn", () => {
    expect(py).toContain("WIDGET_READY_WAIT_S = 12.0");
    expect(py).toContain("WIDGET_STUCK_TEXT = \"stuck looping\"");
    expect(py).toContain("WIDGET_CHECKBOX_TEXT = \"verify you are human\"");
    expect(py).toContain("class WidgetWatcher");
    expect(py).toContain("widget respawned after the click");
    expect(py).toContain("failed verification; not clicking again");
    expect(py).toContain("post-click spinner");
    expect(py).toContain("Stuck looping?");
    expect(py).toContain("def widget_click_record(page)");
    expect(py).toContain("reset_widget_click_record(page)");
    const loop = py.slice(py.indexOf("async def click_tick_box_until_cleared("), py.indexOf("async def click_solve("));
    expect(loop).toContain("at most once");
    expect(loop).toContain("watcher.clicked and watcher.respawned()");
    expect(loop).not.toContain("TICK_BOX_RETRY_S");
    expect(loop).not.toContain("next_click_at");
    // The checkbox is a checkbox even if the label is missing or an animation is still running.
    expect(py).not.toContain("label or anims <= 0");
    expect(py).toContain('if not detail:\n            detail = "the widget did not show a clickable checkbox before the budget ran out; no click was sent"');
    // A Turnstile checkbox input spans the whole label (185 x 24 on the live endpoint): aim at the 24 x 24 tick box
    // square at its left end, and use the browser's own real mouse instead of the library clicking the label text.
    expect(py).toContain("def checkbox_click_point(box: dict | None) -> tuple[float, float]");
    expect(py).toContain("def checkbox_is_wide(box: dict | None) -> bool");
    expect(py).toContain("the tick box sits in a wide label box");
    expect(py).toContain("the real mouse clicks the tick box square itself");
    expect(py).toContain('checkbox_is_wide((watcher.checkbox or snap.get("checkbox") or {}).get("box"))');
    // A library click followed by its own post-click timeout is not a failed click: the page and watcher decide.
    expect(py).toContain("playwright-captcha clicked the checkbox; its post-click check did not confirm");
    expect(py).toContain("elif library_clicked:");
  });

  it("uses a per-host profile, logs browser facts and checks the host clock", () => {
    expect(py).toContain("WEB_DL_PROFILE_DIR");
    expect(py).toContain("webdl-profiles");
    expect(py).toContain("def solver_profile_dir(origin_url: str)");
    expect(py).toContain("launch_persistent_context(user_data_dir");
    expect(py).toContain("not shared with VNC calibration");
    expect(py).toContain("navigator.webdriver");
    expect(py).toContain("HeadlessChrome");
    expect(py).toContain("def check_clock_skew(response)");
    expect(py).toContain("host clock is");
    expect(py).toContain("WEB_DL_HEADLESS=false");
  });

  it("keeps the challenge tab in front and gives Chromium a small memory footprint", () => {
    expect(py).toContain("await page.bring_to_front()");
    expect(py).toContain('launch["args"] = ["--disable-dev-shm-usage", "--disable-gpu"]');
    expect(py).toContain('if not headless:\n        launch["args"].append("--window-size=1280,800")');
    expect(py).not.toContain("firefox_user_prefs");
  });
});
