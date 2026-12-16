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
  const py = readFileSync(path.join(ROOT, "camoufox", "capture.py"), "utf8");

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
    // A fetch from about:blank has no origin: Firefox refuses it with "TypeError: Network error when attempting to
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

  it("reads the Turnstile sitekey inside Cloudflare's closed shadow root", () => {
    const constant = (name: string): string => {
      const start = py.indexOf(`${name} = `);
      expect(start).toBeGreaterThan(-1);
      const bodyStart = py.indexOf('"""', start) + 3;
      const end = py.indexOf('"""', bodyStart);
      expect(bodyStart).toBeGreaterThan(3);
      expect(end).toBeGreaterThan(bodyStart);
      return py.slice(bodyStart, end);
    };
    const hook = constant("SHADOW_HOOK_JS");
    const sitekeyScript = constant("TURNSTILE_SITEKEY_JS");
    const iframe = {
      src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/f/ov2/av0/rch/0x4AAAAAAABkMYinukE8n7X-/auto/fbE/new/normal?lang=auto",
    };
    const root = {
      querySelectorAll: (selector: string) => (selector === "iframe" ? [iframe] : []),
    };
    const win: Record<string, unknown> = {};
    const doc = { querySelectorAll: () => [] };
    const Element = function () {} as unknown as {
      new (): { attachShadow: (init: { mode: string }) => unknown };
      prototype: { attachShadow: (init: { mode: string }) => unknown };
    };
    Element.prototype.attachShadow = () => root;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sidecar's own script, run as it is written there
    new Function("window", "document", "Element", hook)(win, doc, Element);
    const created = new Element().attachShadow({ mode: "closed" });
    expect(created).toBe(root);
    expect(win.__riftShadowRoots as unknown[]).toContain(root);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sidecar's own script, run as it is written there
    const found = new Function("window", "document", `return (${sitekeyScript})()`)(win, doc) as {
      sitekey?: string;
      from?: string;
    };
    expect(found.sitekey).toBe("0x4AAAAAAABkMYinukE8n7X-");
    expect(found.from).toBe("the challenge frame URL");
  });

  it("asks EzSolver on the source page and respects WEB_DL_SOLVER=off", () => {
    expect(py).toContain("SHADOW_HOOK_JS");
    expect(py).toContain("async def install_shadow_hook(page)");
    expect(py).toContain("window.__riftDeepAll");
    expect(py).toContain("def solver_off()");
    expect(py).toContain('os.environ.get("WEB_DL_SOLVER")');
    const api = py.slice(py.indexOf("async def run_api_main"));
    expect(api).toContain("install_shadow_hook(page)");
    const solve = py.slice(py.indexOf("async def solve_challenge("));
    expect(solve).toContain("if await challenge_present(page):");
    expect(solve).not.toContain("if await challenge_present(page) and not await has_clearance(page):");
    expect(solve).toContain("await asyncio.to_thread(ezsolver.solve");
    expect(solve).toContain("solver_off()");
    // The sitekey reader reads the Turnstile frame path, where Cloudflare puts its sitekey.
    expect(py).toContain("0x4[A-Za-z0-9_-]");
  });

  it("keeps the challenge tab in front and stops Firefox from throttling its timers", () => {
    expect(py).toContain("await page.bring_to_front()");
    expect(py).toContain('"dom.min_background_timeout_value": 10');
    expect(py).toContain('"dom.timeout.enable_budget_timer_throttling": False');
  });

  it("hooks turnstile.render and delivers the solver token through the widget callback", () => {
    const constant = (name: string): string => {
      const start = py.indexOf(`${name} = `);
      expect(start).toBeGreaterThan(-1);
      const bodyStart = py.indexOf('"""', start) + 3;
      const end = py.indexOf('"""', bodyStart);
      return py.slice(bodyStart, end);
    };
    const hook = constant("TURNSTILE_HOOK_JS");
    const inject = constant("INJECT_TOKEN_JS").replace("__TOKEN__", JSON.stringify("TOKEN-123"));
    const doc = { querySelectorAll: () => [] };
    class FakeObserver {
      observe() {}
      disconnect() {}
    }
    let tick: (() => void) | null = null;
    const win: Record<string, unknown> = {
      turnstile: { render: () => "widget" },
    };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sidecar's own script, run as it is written there
    new Function("window", "document", "MutationObserver", "setInterval", "clearInterval", hook)(
      win,
      doc,
      FakeObserver,
      (fn: () => void) => {
        tick = fn;
        return 1;
      },
      () => {},
    );
    expect(tick).toBeTypeOf("function");
    tick!();
    const fired: string[] = [];
    const opts = {
      sitekey: "0x4AAAAAAADnPIDROrmt1Wwj",
      action: "managed",
      cData: "ray-123",
      callback: (token: string) => fired.push(token),
    };
    (win.turnstile as { render: (target: string, options: unknown) => void }).render("#_ts_box", opts);
    expect((win.__riftTsRenders as Array<{ opts: unknown }>)).toHaveLength(1);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sidecar's own script, run as it is written there
    const wrote = new Function("window", "document", `return (${inject})()`)(win, doc) as {
      fields: number;
      callbacks: string[];
      submitted: boolean;
      widgets: number;
    };
    expect(wrote.widgets).toBe(1);
    expect(wrote.fields).toBe(0);
    expect(wrote.submitted).toBe(false);
    expect(wrote.callbacks).toContain("the Turnstile widget callback");
    expect(fired).toEqual(["TOKEN-123"]);
  });

  it("reads the sitekey, action and cData from the render options and from a child frame URL", () => {
    const constant = (name: string): string => {
      const start = py.indexOf(`${name} = `);
      expect(start).toBeGreaterThan(-1);
      const bodyStart = py.indexOf('"""', start) + 3;
      const end = py.indexOf('"""', bodyStart);
      return py.slice(bodyStart, end);
    };
    const sitekeyScript = constant("TURNSTILE_SITEKEY_JS");
    const win = {
      __riftTsRenders: [
        { opts: { sitekey: "0x4AAAAAAADnPIDROrmt1Wwj", action: "managed", cData: "ray-123" } },
      ],
    };
    const doc = { querySelectorAll: () => [] };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the sidecar's own script, run as it is written there
    const found = new Function("window", "document", `return (${sitekeyScript})()`)(win, doc) as {
      sitekey?: string;
      from?: string;
      action?: string;
      cdata?: string;
    };
    expect(found.sitekey).toBe("0x4AAAAAAADnPIDROrmt1Wwj");
    expect(found.from).toBe("the Turnstile widget's own render options");
    expect(found.action).toBe("managed");
    expect(found.cdata).toBe("ray-123");
    // The hooks are installed on the context (every document/frame), the page, and every open child frame.
    expect(py).toContain("async def install_shadow_hook(page)");
    expect(py).toContain("await context.add_init_script(script)");
    expect(py).toContain("for place in [page] + _child_frames(page):");
    expect(py).toContain("async def turnstile_sitekey(page) -> tuple[str, str, str, str]");
    expect(py).toContain("for frame in _child_frames(page):");
    expect(py).toContain("sitekey_from_url(frame.url or \"\")");
    expect(py).toContain("await install_shadow_hook(self.page)");
    // The solver gets the widget's own action and cData, and its failures are named EzSolver in the row.
    expect(py).toContain("action=action, cdata=cdata");
    expect(py).toContain("EzSolver returned a token in {spent} s, but the challenge stayed up");
    expect(py).toContain("EzSolver is not answering");
    expect(py).toContain("EzSolver was not asked: no Turnstile sitekey was found");
  });
});
