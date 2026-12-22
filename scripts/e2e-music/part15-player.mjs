// Video player and Continue Watching: remembered volume / subtitles / audio language / speed on the next episode, a held
// skip key that adds up into one seek, the extra shortcuts, and "Remove from Continue Watching".
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { chromium, devices, request, check, sleep, until, summary, login, BASE, E } from "./lib.mjs";
const Database = createRequire(import.meta.url)("better-sqlite3");
const api = await request.newContext({ baseURL: BASE });
const profileId = await login(api);

// two 2-minute episodes with English + Japanese audio and English + Spanish subtitles
const dir = `${E}/media/show`; fs.mkdirSync(dir, { recursive: true });
const ff = (args) => { const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "utf8" }); if (r.status) throw new Error(r.stderr); };
ff(["-f", "lavfi", "-i", "testsrc=s=320x180:r=10:d=120", "-f", "lavfi", "-i", "sine=440:d=120", "-f", "lavfi", "-i", "sine=660:d=120", "-map", "0", "-map", "1", "-map", "2",
  "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "200k", "-g", "20", "-c:a", "libopus", "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=jpn", "-disposition:a:0", "default", `${dir}/e1.webm`]);
fs.copyFileSync(`${dir}/e1.webm`, `${dir}/e2.webm`);
// one line that is always there and, from 1:20 on, a second one; plus 3000 more far away (the size of a long film)
const ts = (s) => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;
fs.writeFileSync(`${dir}/s.vtt`, "WEBVTT\n\n00:00.000 --> 02:00.000\nhello <i>there</i>\n\n01:20.000 --> 01:22.000\nsecond\n\n" + Array.from({ length: 3000 }, (_, i) => `${ts(200 + i * 2)} --> ${ts(201 + i * 2)}\nline ${i}\n`).join("\n"));
const db = new Database(`${E}/rift.db`); db.pragma("busy_timeout = 5000");
const now = Date.now();
db.prepare("DELETE FROM Title WHERE id = 'tshow'").run(); db.prepare("DELETE FROM MediaFile WHERE id IN ('file1','file2')").run();
db.prepare("INSERT INTO Title (id,type,tmdbId,title,year,posterPath,backdropPath,overview,createdAt,updatedAt) VALUES ('tshow','show',1003,'Player Show',2020,'/p1.jpg','/b1.jpg','x',?,?)").run(now, now);
db.prepare("INSERT INTO Season (id,titleId,number) VALUES ('tseason','tshow',1)").run();
for (const n of [1, 2]) {
  db.prepare("INSERT INTO Episode (id,titleId,seasonId,season,number,name) VALUES (?,'tshow','tseason',1,?,?)").run(`ep${n}`, n, `Part ${n}`);
  db.prepare("INSERT INTO MediaFile (id,episodeId,path,size,durationSec,container,videoCodec,audioCodec,createdAt) VALUES (?,?,?,?,120,'webm','vp8','opus',?)").run(`file${n}`, `ep${n}`, `${dir}/e${n}.webm`, fs.statSync(`${dir}/e${n}.webm`).size, now);
  for (const [i, l, name] of [[0, "eng", "English"], [1, "spa", "Español"]]) db.prepare("INSERT INTO Subtitle (id,mediaFileId,language,label,format,path,createdAt) VALUES (?,?,?,?,'vtt',?,?)").run(`sub${n}${i}`, `file${n}`, l, name, `${dir}/s.vtt`, now + i);
}

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
process.on("exit", () => { try { browser.process()?.kill("SIGKILL"); } catch {} });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, storageState: await api.storageState() });
await ctx.addCookies([{ name: "rift_app", value: "stream", url: BASE }]);
await ctx.route("https://image.tmdb.org/**", (r) => r.fulfill({ contentType: "image/jpeg", body: fs.readFileSync(E + "/fake-cover.jpg") }));
const page = await ctx.newPage();
const errors = []; page.on("pageerror", (e) => errors.push(e.message));
const V = () => page.evaluate(() => { const v = document.querySelector("video"); return { t: v.currentTime, vol: v.volume, muted: v.muted, rate: v.playbackRate, paused: v.paused, ready: v.readyState, subs: [...v.textTracks].map((x) => x.mode) }; });
const playing = () => until(async () => { const v = await V(); return !v.paused && v.ready >= 3 && v.t > 0.3 && v; }, 30000);
const menu = async (label, item) => { await page.mouse.move(300 + Math.random() * 50, 300); await page.getByRole("button", { name: label, exact: true }).click(); await page.locator("[data-player-ui] button", { hasText: item }).last().click(); await sleep(200); };

await page.goto(`${BASE}/watch/file1`);
check("episode 1 plays", await playing(), JSON.stringify(await V().catch(() => null)));

// ---- held skip key
await page.evaluate(() => { const v = document.querySelector("video"); window.__seeks = 0; v.addEventListener("seeking", () => window.__seeks++); });
const t0 = (await V()).t;
await page.keyboard.down("ArrowRight");
for (let i = 0; i < 20; i++) { await page.keyboard.down("ArrowRight"); await sleep(30); }
await page.keyboard.up("ArrowRight");
const label = await page.locator('[aria-hidden="true"] span', { hasText: / s$/ }).first().textContent().catch(() => "");
await sleep(900);
const held = await V(), seeks = await page.evaluate(() => window.__seeks);
check("holding → adds up into at most two seeks", seeks >= 1 && seeks <= 2 && held.t - t0 > 40, `${seeks} seeks, ${t0.toFixed(0)} s -> ${held.t.toFixed(0)} s`);
check("the overlay shows the total skipped", /^\d{2,3} s$/.test(label) && Number.parseInt(label) >= 40, label);
await page.keyboard.press("ArrowLeft"); await sleep(200);
const one = await V();
check("a single press skips 10 s at once", Math.abs(held.t - 10 - one.t) < 2, `${held.t.toFixed(1)} -> ${one.t.toFixed(1)}`);
await sleep(600);
await page.keyboard.press("5"); await sleep(300);
check("number keys jump: 5 = the middle", Math.abs((await V()).t - 60) < 2, String((await V()).t));
await page.keyboard.press("1"); await sleep(300);

// ---- seek bar: moves at once, the video follows
const bar = () => page.evaluate(() => { const f = document.querySelector("[data-seek-fill]"); return { at: Number(/scaleX\(([\d.]+)\)/.exec(f?.style.transform)?.[1] ?? -1) * 120, seeking: document.querySelector("video").seeking }; });
await page.mouse.move(640, 400); await sleep(100);
const sb = await page.locator('input[aria-label="Seek"]').boundingBox();
const X = (f) => sb.x + 7 + (sb.width - 14) * f, Y = sb.y + sb.height / 2;
await page.evaluate(() => { window.__seeks = 0; });
await page.mouse.move(X(0.1), Y); await page.mouse.down();
for (let i = 1; i <= 25; i++) { await page.mouse.move(X(0.1 + i * 0.02), Y); await sleep(16); }
const mid = await bar(), seeksMid = await page.evaluate(() => window.__seeks), bubble = await page.locator("[data-seek-time]").textContent();
check("dragging moves the bar without seeking on every step", Math.abs(mid.at - 72) < 2 && seeksMid === 0, `bar ${mid.at.toFixed(1)} s, ${seeksMid} seeks`);
check("and shows the time above the thumb", /^1:1[123]$/.test(bubble), bubble);
await page.mouse.up(); await sleep(400);
check("letting go seeks once", Math.abs((await V()).t - 72) < 2.5 && (await page.evaluate(() => window.__seeks)) === 1, `${(await V()).t.toFixed(1)} s, ${await page.evaluate(() => window.__seeks)} seeks`);
await page.mouse.click(X(0.25), Y); await sleep(400);
check("a click on the bar seeks", Math.abs((await V()).t - 30) < 2.5, String((await V()).t));

// ---- choices
await menu("Subtitles", "Español");
check("Spanish subtitles are on", (await V()).subs.join() === "disabled,hidden", (await V()).subs.join());
await page.keyboard.press("c"); await sleep(150);
check("C switches them off", !(await V()).subs.includes("hidden"));
await page.keyboard.press("c"); await sleep(150);
check("C brings the same track back, not the first one", (await V()).subs.join() === "disabled,hidden", (await V()).subs.join());

// ---- how subtitles look
const subs = () => page.evaluate(() => { const el = document.querySelector('[data-subs="bottom"]'), t = el.querySelector("span"), r = t?.getBoundingClientRect(); return { text: el.innerText.trim(), bottom: r ? Math.round(innerHeight - r.bottom) : null, px: parseFloat(getComputedStyle(el).fontSize), color: getComputedStyle(el).color, bar: Math.round(innerHeight - (document.querySelector('input[aria-label="Seek"]')?.getBoundingClientRect().top ?? innerHeight)) }; });
const press = async (name, n = 1) => { for (let i = 0; i < n; i++) await page.getByRole("button", { name, exact: true }).click(); await sleep(300); };
await page.mouse.move(500, 300); await sleep(400);
let look = await subs();
check("subtitles stay above the controls", look.text === "hello there" && look.bottom >= look.bar, JSON.stringify(look));
await page.screenshot({ path: `${E}/subs-controls.png` });
check("nothing scrolls the player sideways", await page.evaluate(() => { for (let e = document.querySelector("video"); e; e = e.parentElement) if (e.scrollLeft || e.scrollWidth > e.clientWidth + 1) return false; return true; }));
check("the controls hide", await until(async () => (await subs()).bar === 0, 6000)); await sleep(350);
look = await subs();
check("subtitles are off the bottom edge", look.bottom > 720 * 0.07 && look.bottom < 720 * 0.12, JSON.stringify(look));
await menu("Subtitles", "Size, position");
await page.getByRole("dialog", { name: "Subtitle settings" }).waitFor();
await press("Bigger", 2); await press("Higher", 3); await page.getByRole("button", { name: "Yellow" }).click(); await page.getByRole("button", { name: "Outline" }).click(); await sleep(300);
const big = await subs();
check("size, height and colour change at once", big.px > look.px * 1.45 && big.bottom > look.bottom + 60 && big.color === "rgb(255, 228, 92)", JSON.stringify(big));
await page.screenshot({ path: `${E}/subs-settings.png` });
await page.evaluate(() => { document.querySelector("video").pause(); document.querySelector("video").currentTime = 79; }); await sleep(300);
const early = await subs();
const cost = await page.evaluate(async () => { const t = performance.now(); document.querySelector('[aria-label="Show earlier"]').click(); await new Promise((r) => setTimeout(r, 0)); return performance.now() - t; });
await press("Show earlier", 4); // 1.25 s earlier in all
const shifted = await subs();
check("timing moves the lines", !early.text.includes("second") && shifted.text.includes("second"), `${JSON.stringify(early.text)} -> ${JSON.stringify(shifted.text)}`);
check("moving 3000 lines is quick", cost < 150, `${cost.toFixed(0)} ms`);
await page.keyboard.press("ArrowUp"); await page.keyboard.press("ArrowUp");
check("arrows stay inside the settings", await page.evaluate(() => !!document.activeElement.closest('[role="dialog"]')));
await page.keyboard.press("Escape"); await sleep(400);
check("Escape closes them and returns to the Subtitles button", (await page.getByRole("dialog").count()) === 0 && page.url().endsWith("/watch/file1") && (await page.evaluate(() => document.activeElement.getAttribute("aria-label"))) === "Subtitles");
await page.evaluate(() => { document.activeElement.blur(); document.querySelector("video").play(); });
await page.evaluate(() => { document.querySelector("video").volume = 0.3; });
await page.keyboard.press(">"); await sleep(200);
check("> speeds up", (await V()).rate === 1.25, String((await V()).rate));
await menu("Audio", "Japanese");
check("Japanese audio plays", await playing(), JSON.stringify(await V()));

// each track / episode used to keep its own transcode until it idled out: the third one hit the worker's limit (2)
const sessions = async () => (await (await fetch("http://127.0.0.1:4100/sessions", { headers: { Authorization: "Bearer e2e" } })).json()).length;
await menu("Audio", "English"); await playing(); await menu("Audio", "Japanese");
check("switching tracks back and forth keeps playing", await playing(), JSON.stringify(await V()));
check("and leaves at most one transcode running", await until(async () => (await sessions()) <= 1, 5000), String(await sessions()));

// ---- next episode keeps all of it
await page.keyboard.press("n");
await page.waitForURL("**/watch/file2", { timeout: 15000 });
check("N opens the next episode", await playing());
await sleep(300);
const v2 = await V();
check("volume carries over", Math.abs(v2.vol - 0.3) < 0.01, String(v2.vol));
check("subtitles carry over", v2.subs.join() === "disabled,hidden", v2.subs.join());
const l2 = await subs();
check("the look carries over", l2.px === big.px && l2.color === big.color, JSON.stringify(l2));
check("speed carries over", v2.rate === 1.25, String(v2.rate));
await page.mouse.move(400, 300);
await page.getByRole("button", { name: "Audio", exact: true }).click();
check("audio language carries over", await page.locator("[data-player-ui] button", { hasText: "Japanese" }).locator("svg").count() === 1);

// ---- a slow server: the bar must not wait for the video
await page.keyboard.press("Escape");
const slow = await ctx.newPage(); slow.on("pageerror", (e) => errors.push(e.message));
await api.post("/api/progress", { data: { mediaFileId: "file1", position: 25, duration: 120 } });
let hold = 2500;
await slow.route("**/api/{stream,media}/**", async (r) => { if (/info/.test(r.request().url())) return r.continue(); await sleep(hold); await r.continue().catch(() => {}); });
await slow.goto(`${BASE}/watch/file1`);
const sBar = () => slow.evaluate(() => { const f = document.querySelector("[data-seek-fill]"), v = document.querySelector("video"); return { at: f ? Number(/scaleX\(([\d.]+)\)/.exec(f.style.transform)[1]) * 120 : -1, ready: v.readyState, seeking: v.seeking, t: v.currentTime }; });
await slow.locator("[data-seek-fill]").waitFor({ state: "attached" });
const opening = await sBar();
check("the bar starts at the resume point before the video has loaded", opening.ready < 2 && Math.abs(opening.at - 25) < 1, JSON.stringify(opening));
await slow.keyboard.press("ArrowRight"); await sleep(100);
const skipped = await sBar();
check("a skip while loading shows at once", skipped.ready < 2 && Math.abs(skipped.at - 35) < 1, JSON.stringify(skipped));
let back = 0; const seen = [];
const ok = await until(async () => { const b = await sBar(); seen.push(b.at.toFixed(0)); if (b.at < 34) back++; return b.ready >= 3 && !b.seeking && b.t >= 35 && b.t < 45; }, 30000, 50);
check("and the video starts there, the bar never jumps back", ok && back === 0, JSON.stringify([...new Set(seen)]));
await slow.unrouteAll({ behavior: "ignoreErrors" }); await slow.goto(BASE + "/"); await slow.close();

// ---- phone: subtitles belong to the small picture, the settings leave it visible, a finger can drag the bar
const phone = await browser.newContext({ ...devices["Pixel 7"], storageState: await ctx.storageState() });
const ph = await phone.newPage(); ph.on("pageerror", (e) => errors.push(e.message));
await ph.addInitScript(() => localStorage.setItem("rift.player", JSON.stringify({ subtitle: { language: "eng", label: "English" } })));
await ph.goto(`${BASE}/watch/file1`);
const line = ph.locator('[data-subs="bottom"] span').first(); await line.waitFor({ timeout: 20000 });
const place = () => ph.evaluate(() => { const v = document.querySelector("video"), r = document.querySelector('[data-subs="bottom"] span').getBoundingClientRect(), h = innerWidth * v.videoHeight / v.videoWidth, top = (innerHeight - h) / 2; return { inside: r.top > top && r.bottom <= top + h, px: parseFloat(getComputedStyle(document.querySelector('[data-subs="bottom"]')).fontSize) }; });
check("phone upright: the text is on the picture and readable", await until(async () => { const p = await place(); return p.inside && p.px >= 16; }, 10000), JSON.stringify(await place()));
await until(() => ph.evaluate(() => document.querySelector("video").currentTime > 1)); // playing, so the duration and the layout are settled
if (!(await ph.locator('input[aria-label="Seek"]').count())) { await ph.touchscreen.tap(200, 200); await ph.locator('input[aria-label="Seek"]').waitFor(); }
const pb = await ph.locator('input[aria-label="Seek"]').boundingBox(), cdp = await phone.newCDPSession(ph);
const touchAt = (type, f) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: pb.x + pb.width * f, y: pb.y + pb.height / 2 }] });
await touchAt("touchStart", 0.1); for (let i = 1; i <= 20; i++) { await touchAt("touchMove", 0.1 + i * 0.02); await sleep(16); }
await sleep(3600); // held still: the controls stay
const heldBar = await ph.locator("[data-seek-time]").textContent().catch(() => "gone");
await touchAt("touchEnd"); await sleep(500);
const phT = await ph.evaluate(() => document.querySelector("video").currentTime);
check("phone: dragging the bar seeks when the finger lifts", /^(59|1:0[01])$|^0:59$/.test(heldBar) && Math.abs(phT - 60) < 4, `${heldBar} -> ${phT.toFixed(1)} s`);
await ph.getByRole("button", { name: "Subtitles", exact: true }).tap(); await ph.getByText("Size, position").tap(); await sleep(400);
const cover = await ph.evaluate(() => { const a = document.querySelector('[role="dialog"]').getBoundingClientRect(), b = document.querySelector('[data-subs="bottom"] span').getBoundingClientRect(); return b.bottom <= a.top; });
check("phone: the settings don't cover the text", cover);
await ph.screenshot({ path: `${E}/subs-phone.png` });
await ph.setViewportSize({ width: 839, height: 412 }); await sleep(400);
await ph.screenshot({ path: `${E}/subs-phone-land.png` });
await ph.goto(BASE + "/"); await phone.close();

// ---- Continue Watching
await page.goto(BASE + "/");
check("leaving the player frees the transcode", await until(async () => (await sessions()) === 0, 5000), String(await sessions()));
await sleep(500); // the player's own last save is in
await api.post("/api/progress", { data: { mediaFileId: "file2", position: 20, duration: 120 } });
await page.reload();
const row = page.locator("section", { has: page.locator("h2", { hasText: "Continue Watching" }) });
await row.locator("[data-card]").first().waitFor({ timeout: 20000 });
await row.locator("[data-card]").first().hover(); await sleep(1300);
await page.screenshot({ path: `${E}/continue-watching.png` });
await row.getByRole("button", { name: "Remove from Continue Watching" }).click({ timeout: 5000 });
check("the card disappears at once", await until(async () => (await row.count()) === 0, 2000));
await sleep(300);
await page.reload(); await page.locator("h2", { hasText: "Recently Added" }).first().waitFor({ timeout: 20000 }); await sleep(800);
check("and stays away after a reload", (await row.count()) === 0);
const kept = db.prepare("SELECT positionSec, hidden FROM WatchProgress WHERE profileId = ? AND mediaFileId = 'file2'").get(profileId);
check("the resume position is kept", kept?.positionSec === 20 && kept.hidden === 1, JSON.stringify(kept));
await api.post("/api/progress", { data: { mediaFileId: "file2", position: 25, duration: 120 } });
await page.reload();
check("watching it again brings it back", await until(async () => (await row.count()) === 1, 10000));
check("no page errors", errors.length === 0, errors.join(" | "));
await browser.close();
summary();
