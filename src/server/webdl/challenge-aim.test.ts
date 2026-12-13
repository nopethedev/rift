/**
 * Guards on the sidecar's aim point: what it measures, what it proves before a click, and what it records afterwards.
 *
 * The owner's page circled and never pressed the box. Each guard here names one of the facts that made that possible:
 * a click on a point the page does not call the challenge, a point inside a scaled frame mapped as if it were not
 * scaled, a ring of our own counted as a hit, and a run that stopped after a single click budget.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const py = readFileSync(path.join(process.cwd(), "scripts/camoufox/capture.py"), "utf8");
const fixture = readFileSync(path.join(process.cwd(), "scripts/fixtures/host-server.mjs"), "utf8");

describe("the aim point is measured and checked before a click", () => {
  it("measures the box inside the frame, in the frame's own document", () => {
    expect(py).toContain("async def frame_box(frame, selector: str)");
    expect(py).toContain("const r = el.getBoundingClientRect();");
    expect(py).toContain("async def frame_rect(frame) -> dict | None");
    expect(py).toContain("element = await frame.frame_element()");
    expect(py).toContain('inner = await frame.evaluate("() => [window.innerWidth, window.innerHeight]")');
  });

  it("maps a point through the frame's scale and its place on the page, in CSS pixels", () => {
    expect(py).toContain("def map_frame_point(rect: dict, inner: tuple[float, float], local: tuple[float, float])");
    expect(py).toContain("scale_x = rect[\"width\"] / width if width > 0 else 1.0");
    expect(py).toContain("return rect[\"x\"] + local[0] * scale_x, rect[\"y\"] + local[1] * scale_y");
    expect(py).toContain("The device pixel\n    ratio never enters here");
  });

  it("accepts a point only when the page names the challenge under it", () => {
    expect(py).toContain("async def verified_target(page) -> dict | None");
    expect(py).toContain("const sel = \"iframe[src*='challenges.cloudflare.com']");
    expect(py).toContain("on_widget = bool(hit.get(\"widget\")) or under.startswith(\"iframe\")");
    expect(py).toContain("if (on_widget or inside_frame) and not hit.get(\"ours\"):");
  });

  it("excludes our own ring from the hit test and hides it for the picture", () => {
    expect(py).toContain("node.getAttribute('data-rift-pointer') !== null");
    expect(py).toContain("data-rift-aim");
    expect(py).toContain("pointer-events:none");
    expect(py).toContain("await set_ring(page, False)\n        await aim_mark(page, x, y, True)");
  });

  it("re-measures instead of clicking a point that is not the challenge", () => {
    expect(py).toContain("if not (hit.get(\"widget\") or str(hit.get(\"under\") or \"\").startswith(\"iframe\")):");
    expect(py).toContain('spot_note = "the aim point was not on the challenge, so no click was placed"');
    // The verified target is what the cadence clicks, and the plain measurement is only for detection.
    expect(py).toContain("found = await verified_target(page)");
    expect(py).toContain("return await measured_point(page)");
  });
});

describe("every attempt leaves a record and a picture", () => {
  it("writes a viewport PNG with the aim drawn on it, into the run's debug folder", () => {
    expect(py).toContain("CHALLENGE_DEBUG_SUFFIX = \"-challenge\"");
    expect(py).toContain("async def aim_shot(page, x: float, y: float, name: str) -> str");
    expect(py).toContain("shot = await page.screenshot(type=\"png\", scale=\"css\", timeout=6000)");
    // The picture is taken just before the click, so it can show the box under the aim and not the page after it.
    expect(py).toContain('path = picture or await aim_shot(page, x, y, f"attempt-{n}.png")');
    expect(py).toContain('picture = await aim_shot(page, press_target[0], press_target[1], f"attempt-{rounds}.png")');
  });

  it("records the rect, the pointer the page reports, what is under it and the viewport", () => {
    expect(py).toContain("async def aim_record(");
    expect(py).toContain("\"pointer\": [round(pointer[0], 1), round(pointer[1], 1)] if pointer else None,");
    expect(py).toContain("\"under\": str(hit.get(\"under\") or \"unknown\")[:80],");
    expect(py).toContain("\"viewport\": [facts[\"width\"], facts[\"height\"]],");
    expect(py).toContain("\"rect\": (target or {}).get(\"rect\"),");
  });

  it("puts the last attempt in the row and the live event", () => {
    expect(py).toContain("def aim_line(record: dict) -> str:");
    expect(py).toContain("if aim:\n            bits.append(aim_line(aim))");
    expect(py).toContain('"aim": aim,');
    expect(py).toContain("pointer at {int(pointer[0])} x, {int(pointer[1])} y");
  });

  it("reads the device pixel ratio, the window and the scroll for the log", () => {
    expect(py).toContain("async def pixel_facts(page) -> dict:");
    expect(py).toContain("window.outerWidth | 0, window.outerHeight | 0]");
    expect(py).toContain("f\"dpr {facts['dpr']:g}, viewport {facts['width']}x{facts['height']}, \"");
  });
});

describe("the loop keeps trying past one budget", () => {
  it("has an outer limit as a setting, a retry and a reload", () => {
    expect(py).toContain("CHALLENGE_OUTER_MS_DEFAULT = 180_000");
    expect(py).toContain('JOB.get("challengeOuterMs") or os.environ.get("WEB_DL_CHALLENGE_OUTER_MS")');
    expect(py).toContain("async def reload_page(page) -> bool");
    expect(py).toContain("if failed_rounds >= CHALLENGE_ROUNDS_BEFORE_RELOAD:");
    expect(py).toContain("click_end = min(outer_end, time.monotonic() + round_s)");
    expect(py).toContain("bits.append(f\"the page was reloaded {reloads} time(s) to start the challenge again\")");
  });

  it("checks the answer for a block before any extraction", () => {
    expect(py).toContain("async def blocked_answer(page, response) -> str");
    expect(py).toContain('if "challenge" in headers.get("cf-mitigated", "").lower():');
    expect(py).toContain("blocked = await blocked_answer(page, response)");
    expect(py).toContain("the challenge handler runs before any extraction");
    // The source endpoint's own 403 goes through the same handler before its answer is read.
    expect(py).toContain("if answer_status in (403, 503) and time.monotonic() < deadline:");
  });

  it("uses that one handler for every page it opens", () => {
    // A host page and the source endpoint both call the same solver: a new host with a Turnstile needs no adapter.
    const calls = [...py.matchAll(/await solve_challenge\(/g)].length;
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(py).toContain("state, click_reason, _how, _secs = await solve_challenge(page, rng, deadline)");
  });
});

describe("the fixtures prove the cases", () => {
  it("serves a 403 with a tick box before the page", () => {
    expect(fixture).toContain("function blockChallengePage(id)");
    expect(fixture).toContain('fixture_block=1');
  });

  it("serves a box in a frame scaled to 0.5 and to 2", () => {
    expect(fixture).toContain("function scaledChallengePage(id, origin)");
    expect(fixture).toContain("const factor = /^scaled2/i.test(id) ? 2 : 0.5;");
    expect(fixture).toContain("transform:scale(${factor})");
  });

  it("serves a box that ignores the first presses", () => {
    expect(fixture).toContain("deadWidgetLinkUrl");
    expect(fixture).toContain("fixture-press");
  });

  it("serves a box that a short press cannot tick", () => {
    // The plain press holds for 70 to 160 ms: this box needs 250 ms, so the first press is refused and the next one
    // has to be a different press. That is what the escalation order is proved on.
    expect(fixture).toContain("if (Date.now() - downAt >= 250) accept();");
  });

  it("serves a box that only a keyboard press or a held press ticks", () => {
    expect(fixture).toContain("const stubbornWidget = gate === \"stubborn\"");
    // The frame ignores a plain click and takes a Space press or a held press, so the escalation is proved by the box ticking.
    expect(fixture).toContain("stubbornPresses");
    expect(fixture).toContain("turnstile/stubborn");
  });
});

/**
 * The owner's last report: the pointer reached the right place and the box still stayed unchecked. The aim was already
 * proven; these guards keep the read-back, the escalations and the order they are tried in.
 */
describe("a press that leaves the box unchecked changes the next press", () => {
  const engine = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "engine.ts"), "utf8");

  it("reads the box and the token back after every press", () => {
    expect(py).toContain("async def click_truth(page) -> dict");
    expect(py).toContain("input[name='cf-turnstile-response']");
    expect(py).toContain('return f"clicked {clicks} time{plural}, checkbox still unchecked, no token"');
    expect(py).toContain('f"clicked {clicks} time{plural}, the box is ticked"');
  });

  it("escalates in the order a person tries, and never repeats the refused press", () => {
    expect(py).toContain('PRESS_STEPS = ("plain", "frame", "off-centre", "space", "enter", "hold", "os")');
    expect(py).toContain('"frame": "a click through the box\'s own frame"');
    expect(py).toContain('"space": "focus on the box and the Space key"');
    expect(py).toContain('"hold": "a press held down for 300 to 400 ms"');
    expect(py).toContain('"os": "a press from the operating system through xdotool"');
    expect(py).toContain("step = PRESS_STEPS[min(escalation, len(PRESS_STEPS) - 1)]");
    // The winning press is pressed three times before the press itself changes, the way the working script repeats it.
    expect(py).toContain("PRESS_REPEAT = 3");
    expect(py).toContain("if step_presses >= PRESS_REPEAT:");
    // A refused press then moves to the next step, and the end of the list walks back one: the same press never runs twice.
    expect(py).toContain("escalation = next_press_index(escalation)");
    const order = ["plain", "frame", "off-centre", "space", "enter", "hold", "os"];
    const steps = py.match(/PRESS_STEPS = \((.*)\)/);
    expect(steps && JSON.parse(`[${steps[1]}]`)).toEqual(order);
    // A real press always ends an interval, with jitter and never a metronome.
    expect(py).toContain("CLICK_INTERVAL_JITTER = (0.9, 1.1)");
    expect(py).toContain("CLICK_INTERVAL_MIN_S = 8.0");
  });

  it("sends each press as a person does: rest, down, hold, up", () => {
    // `Mouse.click` is an instant down and up, and the owner watched exactly that get ignored: the pointer was on the
    // box and the box stayed unchecked. The one press every attempt uses now goes down, stays down and comes up.
    const start = py.indexOf("async def send_click(");
    const end = py.indexOf("async def apply_point(");
    expect(start).toBeGreaterThan(-1);
    const press = py.slice(start, end);
    const at = (needle: string) => press.indexOf(needle);
    // The ring comes first: three tiny moves around the point, then the run onto it.
    expect(at("math.cos(angle) * PRESS_CIRCLE_R")).toBeGreaterThan(-1);
    expect(at("page.mouse.move(x, y, steps=2)")).toBeGreaterThan(at("math.cos(angle) * PRESS_CIRCLE_R"));
    expect(at("await asyncio.sleep(settle)")).toBeGreaterThan(at("page.mouse.move(x, y, steps=2)"));
    expect(at("await page.mouse.down()")).toBeGreaterThan(at("await asyncio.sleep(settle)"));
    expect(at("await asyncio.sleep(down_for)")).toBeGreaterThan(at("await page.mouse.down()"));
    expect(at("await page.mouse.up()")).toBeGreaterThan(at("await asyncio.sleep(down_for)"));
    // The hand comes off the box and rests for 200-500 ms, the same as the working script.
    expect(at("await asyncio.sleep(rest)")).toBeGreaterThan(at("await page.mouse.up()"));
    // The waits are jittered every time, and the down time is a real hold and not zero.
    expect(py).toContain("PRESS_SETTLE_S = (0.04, 0.12)");
    expect(py).toContain("PRESS_HOLD_S = (0.06, 0.18)");
    expect(py).toContain("PRESS_REST_S = (0.2, 0.5)");
    expect(py).toContain("HOLD_S = (0.3, 0.4)");
    // `page.mouse.click` is gone from the press: nothing else is an instant down and up.
    expect(py).not.toContain("await page.mouse.click(");
    // A close under the press is still the named reason.
    expect(press).toContain("raise PageClosed(PAGE_CLOSED[0]) from e");
  });

  it("presses inside the box's own frame first, then from the window system", () => {
    // The page-level press computes a point in the page's viewport and hopes the frame puts the box there. The frame
    // press addresses the element itself, so it is the step right after the plain one.
    expect(py).toContain("async def frame_press(page) -> bool");
    expect(py).toContain("await loc.click(timeout=3000)");
    // The last step is real X input: it needs a display and the tool, and it says so when either is missing.
    expect(py).toContain("async def os_press(page, x: float, y: float, rng: random.Random) -> tuple[bool, str]");
    expect(py).toContain('await xdotool("mousedown", "1")');
    expect(py).toMatch(/await xdotool\("mouseup", "1"\)/);
    // A frame press that finds no box still presses the page, and the row says so.
    expect(py).toContain("no box was found in a frame, so clicked");
    expect(py).toContain("no operating-system press was possible");
  });

  it("says in the row when the window-system press was skipped", () => {
    // The step used to fail silently and fall back to a page press, which is the one press such a widget ignores: three of
    // the owner's runs ended that way and the row never named it. The reason is now a fact of its own.
    expect(py).toContain('OS_PRESS_NOTE = [""]');
    expect(py).toContain("the operating-system press was skipped: the run has no display (DISPLAY is not set)");
    expect(py).toContain("the operating-system press was skipped: xdotool is not installed in this image");
    expect(py).toContain('if press_step == "os":');
    expect(py).toContain("bits.append(OS_PRESS_NOTE[0])");
  });

  it("proves the pointer is on the box before it presses", () => {
    // Only real input sets `:hover`, so the page's own hover chain is the one readback that says where the window
    // system's pointer really is. A hover that is off the box sends no press at all.
    expect(py).toContain("HOVER_CHAIN_JS");
    expect(py).toContain("document.querySelectorAll(':hover')");
    expect(py).toContain('if not (hover or {}).get("widget"):');
    expect(py).toContain('if hover.get("widget"):\n            break');
    expect(py).toContain("the window system's pointer landed on");
    // The window origin is corrected by what the hover proved, once per run.
    expect(py).toContain("OS_ORIGIN_SHIFT[0] += dx");
    expect(py).toContain("OS_SHIFT_TRIED[0] = True");
    // Move, prove, down, hold, up: a single `xdotool click` is not used any more.
    const start = py.indexOf("async def os_press(");
    const end = py.indexOf("def watch_challenge_status(");
    expect(start).toBeGreaterThan(-1);
    const press = py.slice(start, end);
    const at = (needle: string) => press.indexOf(needle);
    expect(at("await xdotool(\"mousemove\"")).toBeGreaterThan(-1);
    expect(at("await hover_chain(page)")).toBeGreaterThan(at("await xdotool(\"mousemove\""));
    expect(at('await xdotool("mousedown", "1")')).toBeGreaterThan(at("await hover_chain(page)"));
    expect(at("await asyncio.sleep(rng.uniform(*OS_PRESS_HOLD_S))")).toBeGreaterThan(at('await xdotool("mousedown", "1")'));
    // The hold is a hand's hold, not a tap, and it is a setting so the row can name it.
    expect(py).toContain("OS_PRESS_HOLD_S = (0.07, 0.16)");
    expect(at("await xdotool(\"mouseup\"")).toBeGreaterThan(at('await xdotool("mousedown", "1")'));
    expect(press).not.toContain('"click"');
  });

  it("records the events the press really made, in the page and in the frame", () => {
    // A trusted press Cloudflare ignores and a press that missed the frame look the same in a row. The capture-phase
    // listener in each place is what tells them apart, so it must be installed before the move and read after the press.
    expect(py).toContain("PRESS_EVENT_JS");
    expect(py).toContain("w.addEventListener(type, keep, true)");
    expect(py).toContain("trusted: !!ev.isTrusted");
    expect(py).toContain("pageX: Math.round((ev.pageX || 0) * 10) / 10");
    expect(py).toContain("async def install_press_events(page) -> int");
    expect(py).toContain("async def press_events(page) -> tuple[list[dict], list[dict]]");
    expect(py).toContain("async def press_geometry(");
    const start = py.indexOf("async def os_press(");
    const end = py.indexOf("def watch_challenge_status(");
    const press = py.slice(start, end);
    const at = (needle: string) => press.indexOf(needle);
    // Listeners first, then the pointer, then the button: an event before the listener is installed is lost.
    expect(at("await install_press_events(page)")).toBeGreaterThan(-1);
    expect(at("await install_press_events(page)")).toBeLessThan(at("OS_PRESS_HOLD_S"));
    expect(at('await xdotool("mousedown", "1")')).toBeGreaterThan(at("await install_press_events(page)"));
    // The evidence names the two failures differently, so the next row says which one it was.
    expect(py).toContain("the press reached the challenge frame:");
    expect(py).toContain("no event reached the challenge frame");
    expect(py).toContain("so the point is outside the frame");
    expect(py).toContain("no press was sent, so a silent frame is not evidence");
  });

  it("logs where the pointer, the window and the page really are", () => {
    // A window that is not at the Xvfb origin or a viewport that is not the whole window moves every press by a fixed
    // amount, and this is the line that shows it instead of another guess.
    expect(py).toContain('await xdotool_read("getmouselocation", "--shell")');
    expect(py).toContain('await xdotool_read("getwindowgeometry", "--shell", window_id)');
    expect(py).toContain("window.screenX | 0, window.screenY | 0");
    expect(py).toContain("(window.outerHeight | 0) - (window.innerHeight | 0)");
    expect(py).toContain("window.devicePixelRatio || 1");
    expect(py).toContain("def geometry_line(geometry: dict) -> str");
    expect(py).toContain("xdotool put the pointer at");
    expect(py).toContain("the page says screen");
    expect(py).toContain("the box is {int(float(local.get('x') or 0))} x");
    // The geometry travels with the press, and a refusal carries it too.
    expect(py).toContain("OS_EVIDENCE[0][\"geometry\"] = await press_geometry(page, sx, sy, (x, y), box)");
    expect(py).toContain("bits.append(geometry_line(evidence.get(\"geometry\") or {}))");
  });

  it("aims from the frame's box, read again immediately before the press", () => {
    // The old aim came from the page's own measurement and a fixed offset. The frame's place on the page plus the box's
    // place inside it is the only point that survives a widget that moved, scrolled or re-rendered.
    expect(py).toContain("async def frame_checkbox_point(page) -> dict | None");
    expect(py).toContain("rect = await frame_rect(frame)");
    expect(py).toContain("local = await frame_box(frame, selector)");
    expect(py).toContain("x, y = map_frame_point(");
    const start = py.indexOf("async def os_press(");
    const end = py.indexOf("def watch_challenge_status(");
    const press = py.slice(start, end);
    // Read inside the press, before the move to the point: not cached from the start of the attempt.
    expect(press.indexOf("box = await frame_checkbox_point(page)")).toBeGreaterThan(-1);
    expect(press.indexOf("box = await frame_checkbox_point(page)")).toBeLessThan(
      press.indexOf('await xdotool("mousemove"'),
    );
    expect(press).toContain("if box is not None:\n        x, y = box[\"x\"], box[\"y\"]");
  });

  it("moves the pointer in two steps and presses only after the hover proves the box", () => {
    const start = py.indexOf("async def os_press(");
    const end = py.indexOf("def watch_challenge_status(");
    const press = py.slice(start, end);
    const moves = [...press.matchAll(/await xdotool\("mousemove"/g)].length;
    // A hop, a rest, the point: two moves, and the second one is the aim.
    expect(moves).toBeGreaterThanOrEqual(2);
    expect(press).toContain("if not await xdotool(\"mousemove\", str(sx), str(sy)):");
    // A hover that proves the pointer is off the box is corrected once, and the pointer is placed again to prove it.
    expect(press).toContain("for attempt in range(2):");
    expect(press).toContain("OS_ORIGIN_SHIFT[0] += dx");
    expect(press).toContain("if not await xdotool(\"mousemove\", str(sx), str(sy)):\n            break");
  });

  it("captures what Cloudflare says when a trusted press is refused", () => {
    expect(py).toContain("async def cloudflare_line(page) -> str");
    expect(py).toContain("async def widget_error_text(page) -> str");
    expect(py).toContain("WIDGET_TEXT_JS");
    // The ray is read off the challenge frame's own answer, and a reload under the press is counted, not guessed.
    expect(py).toContain('headers.get("cf-ray") or headers.get("CF-RAY")');
    expect(py).toContain('page.on("framenavigated", on_navigation)');
    expect(py).toContain('"navBefore": int(seen_nav),');
    expect(py).toContain('"the page reloaded under the press" if after > before else "the page did not reload"');
    expect(py).toContain("bits.append(await cloudflare_line(page))");
  });

  it("carries the evidence a refused window-system press is judged by", () => {
    // Where the pointer really was, what the box says, whether a clearance cookie exists, and what Cloudflare answered
    // the challenge frame: together they make the next step a decision.
    expect(py).toContain("async def press_evidence(page, truth: dict | None) -> str");
    expect(py).toContain("the pointer's hover chain was");
    expect(py).toContain("cf_clearance is in the cookies");
    expect(py).toContain("no cf_clearance cookie");
    expect(py).toContain("the challenge frame's own request last answered HTTP");
    expect(py).toContain("watch_challenge_status(page)");
    expect(py).toContain("evidence_note = await press_evidence(page, truth)");
  });

  it("sends the read-back with every challenge event, and the driver keeps it", () => {
    expect(py).toContain('"press": press,');
    expect(py).toContain('"checked": (truth or {}).get("checked"),');
    expect(py).toContain('"escalation": press_step,');
    expect(engine).toContain('...(ev.press ? { press: String(ev.press) } : {})');
    expect(engine).toContain('typeof ev.token === "boolean" ? { token: ev.token }');
  });
});

/** The source route: the item page the site renders, and the gos page its own script fills. */
describe("the catalogue is read off the page, not an endpoint", () => {
  const engine = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "engine.ts"), "utf8");

  it("searches in the site's own box and reads its source table", () => {
    expect(py).toContain("async def run_catalogue_main(");
    expect(py).toContain('page.fill("#search_term", query)');
    expect(py).toContain("table.movie_version");
    expect(py).toContain("async def fill_go_links(page) -> int");
    expect(py).toContain('/links/gos/');
    // The item page's own title travels back, so the caller can check the film it really got.
    expect(py).toContain('pageTitle=page_title');
    // Nothing in the catalogue path asks the JSON endpoint for the list.
    expect(py).not.toContain("getSources");
  });

  it("follows the gos page through its own challenge to the host", () => {
    expect(py).toContain("async def run_follow_main(");
    expect(py).toContain('"type": "follow"');
    expect(engine).toContain('case "catalogue"');
    expect(engine).toContain('case "follow"');
  });
});

/** The launch the working script uses: the facts a page can see are named in the row, not guessed at. */
describe("the launch matches the script that ticks the box", () => {
  it("runs a challenge at a 1280x720 page viewport", () => {
    expect(py).toContain("CHALLENGE_VIEWPORT = (1280, 720)");
    expect(py).toContain('context_args["viewport"] = {"width": CHALLENGE_VIEWPORT[0], "height": CHALLENGE_VIEWPORT[1]}');
    expect(py).toContain('api_context: dict = {"viewport": {"width": CHALLENGE_VIEWPORT[0], "height": CHALLENGE_VIEWPORT[1]}}');
    // A generic capture keeps the window's own size: its ranking is not about a click.
    expect(py).toContain('if not JOB.get("generic"):');
  });

  it("names the browser identity and the canvas setting in the row", () => {
    expect(py).toContain('BROWSER_IDENTITY = ["unknown"]');
    expect(py).toContain("canvas readback {canvas_note}");
    expect(py).toContain("bits.append(BROWSER_IDENTITY[0])");
    // The launch facts the working script leaves at their defaults stay as they are, and the row says what they are.
    expect(py).toContain('launch["canvas_noise"] = False');
    expect(py).toContain('launch["os"] = host_os');
  });
});
