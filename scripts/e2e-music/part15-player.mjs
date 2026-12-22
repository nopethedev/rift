// Video player and Continue Watching: remembered volume / subtitles / audio language / speed on the next episode, a held
// skip key that adds up into one seek, the extra shortcuts, and "Remove from Continue Watching".
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { chromium, request, check, sleep, until, summary, login, BASE, E } from "./lib.mjs";
const Database = createRequire(import.meta.url)("better-sqlite3");
const api = await request.newContext({ baseURL: BASE });
const profileId = await login(api);

// two 2-minute episodes with English + Japanese audio and English + Spanish subtitles
const dir = `${E}/media/show`; fs.mkdirSync(dir, { recursive: true });
const ff = (args) => { const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "utf8" }); if (r.status) throw new Error(r.stderr); };
ff(["-f", "lavfi", "-i", "testsrc=s=320x180:r=10:d=120", "-f", "lavfi", "-i", "sine=440:d=120", "-f", "lavfi", "-i", "sine=660:d=120", "-map", "0", "-map", "1", "-map", "2",
  "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "200k", "-g", "20", "-c:a", "libopus", "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=jpn", "-disposition:a:0", "default", `${dir}/e1.webm`]);
fs.copyFileSync(`${dir}/e1.webm`, `${dir}/e2.webm`);
fs.writeFileSync(`${dir}/s.vtt`, "WEBVTT\n\n00:00.000 --> 02:00.000\nhello\n");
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

// ---- choices
await menu("Subtitles", "Español");
check("Spanish subtitles are on", (await V()).subs.join() === "disabled,showing", (await V()).subs.join());
await page.keyboard.press("c"); await sleep(150);
check("C switches them off", !(await V()).subs.includes("showing"));
await page.keyboard.press("c"); await sleep(150);
check("C brings the same track back, not the first one", (await V()).subs.join() === "disabled,showing", (await V()).subs.join());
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
check("subtitles carry over", v2.subs.join() === "disabled,showing", v2.subs.join());
check("speed carries over", v2.rate === 1.25, String(v2.rate));
await page.mouse.move(400, 300);
await page.getByRole("button", { name: "Audio", exact: true }).click();
check("audio language carries over", await page.locator("[data-player-ui] button", { hasText: "Japanese" }).locator("svg").count() === 1);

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
