// Keyboard / TV remote on the home page: Up from the rows brings the hero back into view (it used to jump to the fixed
// navbar instead, without scrolling), and holding Left/Right keeps the selected card on screen without long frames.
import { chromium, request, check, sleep, until, summary, login, BASE, E } from "./lib.mjs";
import fs from "node:fs";
const api = await request.newContext({ baseURL: BASE });
await login(api);
await api.put("/api/admin/settings", { data: { tmdbApiKey: "fake-key" } });
await sleep(3500); // the settings cache lives 3s
const state = await api.storageState();
const cover = fs.readFileSync(E + "/fake-cover.jpg");
const browser = await chromium.launch();
process.on("exit", () => { try { browser.process()?.kill("SIGKILL"); } catch {} });

const focus = () => {
  const el = document.activeElement;
  const r = el.getBoundingClientRect();
  const row = el.closest("section");
  return {
    where: el.closest("nav") ? "nav" : el.closest("header") ? "hero" : row ? "row" : el === document.body ? "none" : "other",
    row: row?.querySelector("h2")?.textContent ?? null,
    index: row ? [...row.querySelectorAll("[data-card]")].indexOf(el) : -1,
    label: el.getAttribute("aria-label") || el.textContent.trim().slice(0, 40),
    left: r.left, right: r.right, top: r.top, bottom: r.bottom, y: scrollY, w: innerWidth, h: innerHeight,
  };
};

// Keyboard and TV walk the page at the same time; the timing part (holding a key) runs one after the other, undisturbed.
let turn = Promise.resolve(), waiting = 2, open;
const everyone = new Promise((r) => { open = r; });
const arrived = () => { if (--waiting === 0) open(); };
await Promise.all([["keyboard", "", 1], ["TV", "?tv=1", 4]].map(async ([name, query, throttle]) => {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, storageState: state });
  await ctx.route("https://image.tmdb.org/**", (r) => r.fulfill({ contentType: "image/jpeg", body: cover }));
  await ctx.addCookies([{ name: "rift_app", value: "stream", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(BASE + "/" + query, { waitUntil: "load" });
  await page.locator("header h1").first().waitFor({ timeout: 20000 });
  await until(() => page.evaluate(() => document.querySelectorAll("section [data-card]").length > 100));
  await sleep(500);
  const at = () => page.evaluate(focus);
  const press = async (key, wait = 700) => { await page.keyboard.press(key); await sleep(wait); };
  await press("ArrowDown");
  check(`${name}: the first press selects the hero's main button`, (await at()).where === "hero");
  for (let i = 0; i < 4; i++) await press("ArrowDown");
  const deep = await at();
  check(`${name}: Down walks into the rows and scrolls`, deep.where === "row" && deep.y > 300, `${deep.row} y=${Math.round(deep.y)}`);

  // back up, one press at a time: rows first, then the hero, and only then the navbar
  const path = [];
  for (let i = 0; i < 8; i++) { await press("ArrowUp"); const f = await at(); path.push(f); if (f.where === "hero" || f.where === "nav") break; }
  const top = path[path.length - 1];
  check(`${name}: Up goes through the rows to the hero, not the navbar`, top.where === "hero", path.map((p) => p.where === "row" ? p.row : p.where).join(" > "));
  check(`${name}: the hero is fully back in view`, top.y < 2, `scrollY=${Math.round(top.y)}`);
  await page.screenshot({ path: `${E}/remote-${name}-hero.png` });
  await sleep(10000);
  check(`${name}: the selected hero button survives the rotation interval`, (await at()).where === "hero");
  await press("ArrowUp");
  check(`${name}: Up again reaches the navbar`, (await at()).where === "nav");

  // open a card deep in a row and go back: the same card is selected again, on screen
  const toRow = async () => { for (let i = 0; i < 5 && (await at()).where !== "row"; i++) await press("ArrowDown"); };
  await toRow();
  for (let i = 0; i < 12; i++) await press("ArrowRight", 90);
  await sleep(300);
  const left = await at();
  await page.keyboard.press("Enter");
  await page.waitForURL("**/title/**", { timeout: 30000 });
  await page.locator("h1").first().waitFor();
  await sleep(600);
  await page.goBack();
  const back = await until(async () => { const f = await at(); return f.where === "row" && f.index === left.index && f; }, 8000);
  check(`${name}: going back selects the card you opened`, back && back.row === left.row && back.label === left.label, `${left.row} #${left.index} -> ${back ? `${back.row} #${back.index}` : JSON.stringify(await at())}`);
  await sleep(600);
  const rest = await at();
  check(`${name}: and shows it on screen`, rest.left >= 0 && rest.right <= rest.w && rest.top >= 0 && rest.bottom <= rest.h, `x ${Math.round(rest.left)} y ${Math.round(rest.top)}`);
  await press("/", 300);
  check(`${name}: "/" opens the search box`, await page.evaluate(() => document.activeElement?.tagName === "INPUT"));
  await page.keyboard.press("Tab");

  // everything below is timed: wait for the other browser window to finish its part
  await page.goto(BASE + "/" + query, { waitUntil: "load" });
  await until(() => page.evaluate(() => document.querySelectorAll("section [data-card]").length > 100));
  arrived();
  await everyone;
  const before = turn;
  let done; turn = new Promise((r) => { done = r; });
  await before;
  const cdp = await ctx.newCDPSession(page);
  if (throttle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
  // hold Right the way a keyboard repeats: ~30 key events per second
  await toRow();
  const start = await at();
  await page.evaluate(() => {
    window.__f = []; window.__long = 0; window.__off = 0; let last = performance.now(); window.__run = true; window.__keys = [];
    addEventListener("keydown", () => { window.__t = performance.now(); }, true);
    addEventListener("keydown", () => { window.__keys.push(performance.now() - window.__t); });
    const tick = (t) => {
      window.__f.push(t - last); last = t;
      const r = document.activeElement.getBoundingClientRect(); if (r.right < 0 || r.left > innerWidth) window.__off++;
      if (window.__run) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.keyboard.down("ArrowRight");
  const t0 = Date.now();
  while (Date.now() - t0 < 900) { await page.keyboard.down("ArrowRight"); await sleep(33); }
  await page.keyboard.up("ArrowRight");
  const released = await at();
  await sleep(350);
  const perf = await page.evaluate(() => { window.__run = false; const f = window.__f.slice(1).sort((a, b) => a - b); const k = window.__keys.sort((a, b) => a - b); return { frames: f.length, p95: f[Math.floor(f.length * 0.95)], max: f[f.length - 1], off: window.__off, key: k[Math.floor(k.length * 0.9)], worst: k[k.length - 1] }; });
  const settled = await at();
  const info = `${start.index} -> ${released.index}, p95 ${perf.p95.toFixed(0)} ms, max ${perf.max.toFixed(0)} ms, key p90 ${perf.key.toFixed(1)} ms (worst ${perf.worst.toFixed(1)}), off-screen frames ${perf.off}/${perf.frames}`;
  console.log(`      ${name} hold: ${info}`);
  check(`${name}: holding Right moves through the same row`, released.row === start.row && released.index > start.index + 5, info);
  check(`${name}: the selected card never leaves the screen while holding`, perf.off === 0, info);
  check(`${name}: the selection stops when the key is released`, settled.index === released.index, `${released.index} -> ${settled.index}`);
  check(`${name}: and rests fully on screen`, settled.left >= 0 && settled.right <= settled.w, `${Math.round(settled.left)}-${Math.round(settled.right)}`);
  check(`${name}: a key press is handled within a frame`, perf.key < 16, info);
  for (let i = 0; i < 25; i++) { await page.keyboard.down("ArrowRight"); await sleep(90); }
  await page.keyboard.up("ArrowRight");
  const end = await at();
  check(`${name}: holding Right past the last card stays in the row`, end.row === start.row, `${end.row} #${end.index}`);
  await ctx.close();
  done();
}));

// Music: the content is walked before the fixed bars, Left reaches the sidebar, and Up at the top reaches the header.
{
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, storageState: state });
  await ctx.addCookies([{ name: "rift_app", value: "music", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(BASE + "/music", { waitUntil: "load" });
  await page.locator("main [data-row]").first().waitFor({ timeout: 20000 });
  await sleep(800);
  const at = () => page.evaluate(() => { const e = document.activeElement, r = e.getBoundingClientRect(); return { in: e.closest("aside") ? "sidebar" : e.closest("header") ? "header" : e.closest("main") ? "content" : "none", y: scrollY, top: r.top, bottom: r.bottom }; });
  const press = async (k, wait = 350) => { await page.keyboard.press(k); await sleep(wait); return at(); };
  const down = []; for (let i = 0; i < 7; i++) down.push(await press("ArrowDown"));
  check("music: Down walks the content and scrolls it", down.every((f) => f.in === "content") && down.at(-1).y > 0, down.map((f) => `${f.in}@${Math.round(f.y)}`).join(" "));
  check("music: the selection stays between the bars", down.at(-1).top >= 56 && down.at(-1).bottom <= 768, JSON.stringify(down.at(-1)));
  let up; for (let i = 0; i < 14; i++) { up = await press("ArrowUp"); if (up.in !== "content") break; }
  await sleep(500);
  check("music: Up ends in the header with the page at the top", up.in === "header" && (await at()).y < 2, JSON.stringify(await at()));
  await press("ArrowDown"); let left; for (let i = 0; i < 6; i++) { left = await press("ArrowLeft"); if (left.in === "sidebar") break; }
  check("music: Left reaches the sidebar", left.in === "sidebar", JSON.stringify(left));
  await ctx.close();
}
await browser.close();
summary();
