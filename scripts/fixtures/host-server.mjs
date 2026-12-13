/**
 * A fixture video-host site, for proving the downloader chain on a machine where the real hosts are blocked.
 *
 * It is a real HTTP server, not a stub: pages that clear themselves after a challenge, a page that never clears, and a
 * real 8 MB file that answers `Range` requests. The browser test starts it on a random port on 127.0.0.1.
 *
 * Test fixture only. Never part of the production host list, never reachable from a real job (the downloader refuses
 * local and private addresses unless a test passes `allowLocalHosts`).
 *
 * Standalone: `node scripts/fixtures/host-server.mjs` → port 8899, prints the URLs.
 */
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULTS = { port: 0, host: "127.0.0.1", fileBytes: 8 * 1024 * 1024, media: "pattern" };
const STANDALONE_PORT = 8899;

/** Deterministic bytes that look like data (not zeros): a seeded LCG, so every run hashes the same. */
export function fixtureBytes(size) {
  const buf = Buffer.allocUnsafe(size);
  let state = 0x2545f491;
  for (let i = 0; i < size; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

/**
 * A real HLS set cut from the same clip: a media playlist and its transport segments. An HLS row can then be downloaded,
 * probed and imported like the direct file. Without ffmpeg on PATH this rejects, and the fake bytes below are served.
 */
export async function hlsSet(mp4, ffmpeg = process.env.FFMPEG_PATH || "ffmpeg") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fixture-hls-"));
  const input = path.join(dir, "clip.mp4");
  await writeFile(input, mp4);
  const args = [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-i", input, "-c", "copy", "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod",
    "-hls_segment_filename", path.join(dir, "seg%d.ts"), path.join(dir, "index.m3u8"),
  ];
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  const playlist = await readFile(path.join(dir, "index.m3u8"), "utf8");
  const files = new Map([["index.m3u8", Buffer.from(playlist, "utf8")]]);
  for (const line of playlist.split("\n")) {
    const name = line.trim();
    if (!/^seg\d+\.ts$/.test(name)) continue;
    files.set(name, await readFile(path.join(dir, name)));
  }
  return files;
}

/**
 * A real MP4, so the transfer's own ffprobe passes and a full job can finish: ffmpeg writes a testsrc clip, and a trailing
 * `free` box pads it to `size`. A `free` box is part of the MP4 format, so the file stays valid and the byte count is exact.
 * Only the browser/job tests ask for it (`{ media: "video" }`): the no-browser unit tests use the pattern bytes.
 */
export async function videoBytes(size, ffmpeg = process.env.FFMPEG_PATH || "ffmpeg") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fixture-mp4-"));
  const raw = path.join(dir, "clip.mp4");
  const seconds = 25;
  const args = [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=15`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-b:v", "2400k",
    "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", raw,
  ];
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  const clip = await readFile(raw);
  if (!(await stat(raw)).size) throw new Error("ffmpeg wrote an empty clip");
  if (clip.length > size) return clip;
  const room = size - clip.length;
  if (room < 8) return clip;
  const free = Buffer.alloc(room);
  free.writeUInt32BE(room, 0);
  free.write("free", 4, "ascii");
  return Buffer.concat([clip, free]);
}

const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** The 1280x720 stage shared by both page variants. */
const STAGE_CSS = `html,body{margin:0;background:#0b0b0f;color:#e6e6ee;font:14px system-ui,sans-serif}
#stage{position:relative;width:1280px;height:720px;background:#000;overflow:hidden}
#checking{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:20px;letter-spacing:.02em}
#continue{position:absolute;right:24px;bottom:24px;padding:8px 16px;border:1px solid #444;border-radius:6px;background:#17171f;color:#e6e6ee;cursor:pointer}
video{position:absolute;left:0;top:0}
#gate{position:absolute;inset:0;cursor:pointer}
#hot{position:absolute;left:96px;top:112px;width:64px;height:64px;cursor:pointer}
#ring{animation:fixture-spin 1s linear infinite}
@keyframes fixture-spin{to{transform:rotate(360deg)}}`;

const CLEAR_JS = `function clearCheck(){
  var el = document.getElementById('checking');
  if (el) el.remove();
  window.__fixtureCleared = true;
}`;

/** `/v/<id>`: the challenge page clears itself after about 900 ms, then the player asks for the file. */
function autoPage(id) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Fixture ${escapeHtml(id)}</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage"><div id="checking">Checking your browser...</div>
<button id="continue" type="button">Continue</button></div>
<script>
${CLEAR_JS}
var timer = setTimeout(function(){
  clearCheck();
  var v = document.createElement('video');
  v.controls = true; v.width = 1280; v.height = 720; v.src = '/file/${encodeURIComponent(id)}.mp4';
  document.getElementById('stage').appendChild(v);
  var p = v.play(); if (p && p.catch) p.catch(function(){});
}, 900);
document.getElementById('continue').addEventListener('click', function(){
  clearTimeout(timer);
  clearCheck();
  if (!document.querySelector('video')) {
    var v = document.createElement('video');
    v.controls = true; v.width = 1280; v.height = 720; v.src = '/file/${encodeURIComponent(id)}.mp4';
    document.getElementById('stage').appendChild(v);
    var p = v.play(); if (p && p.catch) p.catch(function(){});
  }
});
</script></body></html>`;
}

/**
 * `/v/<id>?gate=1`: no `Continue` marker and no automatic playback. After the overlay clears, a 64x64 hot zone whose
 * centre is 10% / 20% of the stage (x = 128, y = 144) starts the video. Nothing else on the page does.
 */
function gatePage(id) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Fixture ${escapeHtml(id)}</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage"><div id="checking">Checking your browser...</div></div>
<script>
${CLEAR_JS}
setTimeout(function(){
  clearCheck();
  var stage = document.getElementById('stage');
  var gate = document.createElement('div');
  gate.id = 'gate';
  var hot = document.createElement('div');
  hot.id = 'hot';
  gate.appendChild(hot);
  stage.appendChild(gate);
  hot.addEventListener('click', function(){
    if (window.__fixtureGated === 'open') return;
    window.__fixtureGated = 'open';
    gate.remove();
    var v = document.createElement('video');
    v.controls = true; v.width = 1280; v.height = 720; v.src = '/file/${encodeURIComponent(id)}.mp4';
    stage.appendChild(v);
    var p = v.play(); if (p && p.catch) p.catch(function(){});
  });
}, 900);
</script></body></html>`;
}

/**
 * `/api/l?key=<id>` without the `fixture_clear` cookie: a Cloudflare-shaped challenge page, not JSON. It has the real
 * marks (`Just a moment...`, `cf-mitigated: challenge`, a JS-only gate) and clears itself after about 900 ms by setting
 * the cookie and reloading, exactly like a managed challenge. With the cookie it answers the link JSON.
 */
function sourceChallengePage(apiPath, origin, gate) {
  // `gate=1` clears ONLY on a click in the tick box. `self` is the other Cloudflare page: a spinner and nothing to
  // click, which clears itself after about 8 s. `rounds` ignores the first clicks: only the third click clears it. A round
  // presses the box twice, so a browser that clicks once, or only one round, stays stuck.
  const selfOnly = gate === "self";
  const twoRounds = gate === "rounds";
  // `manual` is the source page the owner met: a spinner-looking page whose Turnstile box sits at 50 % / 40 % of the
  // frame and is not one of the boxes the automatic path can find. Its click clears it, nothing else does. Only a saved
  // click at that spot passes it, which is exactly what a source calibration is for.
  const manual = gate === "manual";
  // `late` is the page the owner met on his own box: a spinner with no widget first, and the Turnstile box mounted about
  // 5 s later, inside a cross-origin frame. Only a click inside that frame clears it.
  const lateBox = gate === "late" || gate === "later";
  // `forever` is the owner's real page shape: the loading icon never stops turning while the tick box sits there and can
  // be clicked. A browser that waits for the icon to stop never presses it. `stuck` never shows a box and never clears.
  const foreverSpin = gate === "forever";
  const stuckSpin = gate === "stuck";
  // `late` mounts the box after 5 s (the owner's own page). `later` mounts it after 12 s, which is after the browser's
  // first look, so only a wait that looks again can ever click it.
  const lateDelay = gate === "later" ? 12000 : 5000;
  // `dw` (dead widget): a spinner that never stops above a box inside a cross-origin frame that ignores its first two
  // presses. Only a third click clears it, so a run that presses once and gives up stays blocked.
  const deadWidget = gate === "deadw";
  // `stubborn`: a real tick box inside a cross-origin frame that ignores a plain click at its centre, and takes a Space
  // key or a press held down. It exists to prove the escalation order: the plain and off-centre presses do nothing, the
  // focus and the Space key tick it, and the row names the step that worked.
  const stubbornWidget = gate === "stubborn";
  const boxFrameSrc = `${origin.replace("127.0.0.1", "localhost")}/turnstile/box`;
  const stubbornFrameSrc = `${origin.replace("127.0.0.1", "localhost")}/turnstile/stubborn`;
  const frameSrc = `${origin.replace("127.0.0.1", "localhost")}/turnstile/tick`;
  const clear =
    gate === "1"
      ? "hot.addEventListener('click', clearIt);"
      : foreverSpin
        ? "hot.addEventListener('click', clearIt);"
        : manual
        ? "var spot = document.getElementById('spot');\nif (spot) spot.addEventListener('click', clearIt);"
        : selfOnly
          ? "setTimeout(clearIt, 8000);"
        : twoRounds || lateBox || stuckSpin || deadWidget || stubbornWidget
          ? ""
          : "setTimeout(clearIt, 900);";
  const late = lateBox
    ? `
setTimeout(function () {
  var stage = document.getElementById('stage');
  var f = document.createElement('iframe');
  f.title = 'Challenge';
  f.src = ${JSON.stringify(frameSrc)};
  f.style.cssText = 'position:absolute;left:540px;top:300px;width:300px;height:100px;border:0';
  stage.appendChild(f);
  // The real page stops its loading icon when the widget is ready: the box takes the spinner's place.
  var load = document.getElementById('checking');
  if (load) load.style.display = 'none';
}, ${lateDelay});
addEventListener('message', function (e) {
  if (e.data === 'fixture-tick') clearIt();
});`
    : "";
  const rounds = twoRounds
    ? `
var presses = 0, note = document.getElementById('note');
hot.addEventListener('click', function () {
  presses += 1;
  if (presses >= 3) { clearIt(); return; }
  if (note) note.textContent = 'Still verifying... (' + presses + ' click(s))';
});`
    : "";
  // The dead widget: the box is a real frame from another origin, and the page counts the presses it reports. The first
  // two presses do nothing; the third clears the challenge. The count lives in a cookie, so it survives a reload: the run
  // that reloads the page still needs three presses in total, and the reload path is proven, not skipped.
  const dead = deadWidget
    ? `
function pressesSoFar() {
  var m = /(?:^|;\\s*)fixture_press=(\\d+)/.exec(document.cookie || '');
  return m ? Number(m[1]) : 0;
}
addEventListener('message', function (e) {
  if (e.data !== 'fixture-press') return;
  var presses = pressesSoFar() + 1;
  document.cookie = 'fixture_press=' + presses + '; path=/';
  var note = document.getElementById('note');
  if (note) note.textContent = 'Still verifying... (' + presses + ' press(es))';
  if (presses >= 3) clearIt();
});`
    : "";
  const deadFrame = deadWidget
    ? `<iframe id="deadbox" title="Challenge" src="${boxFrameSrc}" style="position:absolute;left:540px;top:300px;width:300px;height:100px;border:0"></iframe>
  <div id="note" style="position:absolute;left:540px;top:410px;font-size:13px;color:#888"></div>`
    : "";
  // The stubborn frame reports every press it gets and ticks only when the page cleared it, so the row shows the truth.
  const stubborn = stubbornWidget
    ? `
var stubbornPresses = 0, stubbornNote = document.getElementById('note');
addEventListener('message', function (e) {
  if (e.data === 'fixture-tick') { clearIt(); return; }
  if (e.data !== 'fixture-press') return;
  stubbornPresses += 1;
  if (stubbornNote) stubbornNote.textContent = 'Still verifying... (' + stubbornPresses + ' press(es))';
});`
    : "";
  const stubbornFrame = stubbornWidget
    ? `<iframe id="stubbornbox" title="Challenge" src="${stubbornFrameSrc}" style="position:absolute;left:540px;top:300px;width:300px;height:100px;border:0"></iframe>
  <div id="note" style="position:absolute;left:540px;top:410px;font-size:13px;color:#888"></div>`
    : "";
  const stubbornScript = stubborn;
  const spinner = `<div id="checking" style="align-items:center;justify-content:center;flex-direction:column;gap:18px">
    <div id="ring" style="width:44px;height:44px;border:3px solid #555;border-top-color:#e6e6ee;border-radius:50%"></div>
    <div>Performing security verification</div>
    <div style="font-size:12px;color:#888">Verifying...</div>
    <div style="font-size:11px;color:#666">Ray ID a68fa5873ca70723</div>
  </div>`;
  const tick = `<div id="checking" style="align-items:flex-start;justify-content:flex-start"></div>
  <div id="tick" role="checkbox" aria-label="Verify you are human"></div>
  <div id="ticklabel">Verify you are human</div>
  <div id="note" style="position:absolute;left:600px;top:390px;font-size:13px;color:#888"></div>`;
  // A spinner page, the late box page and the stuck page show only the loading icon; the owner's real shape shows the
  // icon still turning above a tick box that is already clickable.
  const widget = foreverSpin ? `${spinner}${tick}` : selfOnly || lateBox || manual || stuckSpin ? spinner : tick;
  // The dead widget page shows the spinner and the box's own frame, and no page-level box of ours.
  const widgetPage = deadWidget ? `${spinner}${deadFrame}` : stubbornWidget ? `${spinner}${stubbornFrame}` : widget;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Just a moment...</title>
<style>${STAGE_CSS}
#tick{position:absolute;left:600px;top:330px;width:28px;height:28px;border:2px solid #555;border-radius:4px;background:#17171f;cursor:pointer}
#ticklabel{position:absolute;left:640px;top:334px;font-size:15px;color:#ddd}
${manual ? "#spot{position:fixed;left:50%;top:40%;width:34px;height:34px;margin:-17px 0 0 -17px;border:2px solid #555;border-radius:4px;background:#17171f;box-sizing:border-box;cursor:pointer}\n#spotlabel{position:fixed;left:calc(50% + 26px);top:calc(40% - 9px);font-size:15px;color:#ddd}" : ""}
</style></head><body>
<div id="stage">
  ${widgetPage}
  ${manual ? '<div id="spot" role="presentation"></div><div id="spotlabel">Tap the box</div>' : ""}
</div>
<script>
var hot = document.getElementById('tick');
function clearIt() {
  document.cookie = 'fixture_clear=1; path=/';
  location.replace('${apiPath}');
}
${clear}${rounds}${late}${dead}${stubbornScript}
</script>
</body></html>`;
}

/**
 * `/?challenge=1&to=…`: the site root behind a click-only challenge. A 302 from the endpoint lands here, and the click
 * clears the challenge in place. The page never navigates back: only the downloader can ask the endpoint again, which is
 * exactly the behaviour a redirect to root must not lose.
 */
function rootChallengePage(to) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture source</title>
<style>${STAGE_CSS}
#tick{position:absolute;left:600px;top:330px;width:28px;height:28px;border:2px solid #555;border-radius:4px;background:#17171f;cursor:pointer}
#ticklabel{position:absolute;left:640px;top:334px;font-size:15px;color:#ddd}
</style></head><body>
<div id="stage">
  <div id="challenge">
    <div id="tick" role="checkbox" aria-label="Verify you are human"></div>
    <div id="ticklabel">Verify you are human</div>
  </div>
</div>
<script>
document.getElementById('tick').addEventListener('click', function () {
  document.cookie = 'fixture_clear=1; path=/';
  var box = document.getElementById('challenge');
  if (box) box.remove();
  var stage = document.getElementById('stage');
  if (stage) stage.textContent = 'Verified. The endpoint may be asked again.';
});
window.__fixtureChallengeFor = ${JSON.stringify(to)};
</script>
</body></html>`;
}

/**
 * `/turnstile/stubborn`: a real tick box that ignores a short press at its centre, which is what the plain press, the
 * frame press and the off-centre press are. It takes a Space/Enter key press or a press held down for 250 ms or more. It
 * proves the escalation order on a press that is refused, not only on a budget.
 */
function turnstileStubbornPage() {
      return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Turnstile</title>
<style>html,body{margin:0;background:#fff;color:#222;font:13px system-ui,sans-serif}
#tick{position:absolute;left:34px;top:44px;width:24px;height:24px;margin:0;border:2px solid #555;cursor:pointer;box-sizing:border-box}
#tick[aria-checked="true"]{background:#2e7d32;border-color:#2e7d32}
#label{position:absolute;left:68px;top:46px}</style></head><body>
<div id="tick" role="checkbox" tabindex="0" aria-checked="false" aria-label="Verify you are human"></div>
<div id="label">Verify you are human</div>
<script>
var tick = document.getElementById('tick');
var downAt = 0;
function report() { parent.postMessage('fixture-press', '*'); }
function accept() {
  if (tick.getAttribute('aria-checked') === 'true') return;
  tick.setAttribute('aria-checked', 'true');
  parent.postMessage('fixture-tick', '*');
}
// A short press at the centre is ignored on purpose: nothing changes unless the press was held down long enough.
tick.addEventListener('mousedown', function () { downAt = Date.now(); report(); });
tick.addEventListener('click', function () {
  if (Date.now() - downAt >= 250) accept();
});
// A focused box takes the keyboard: the Space key or Enter is what a person presses when a click does nothing.
tick.addEventListener('keydown', function (e) {
  report();
  if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter') accept();
});
</script></body></html>`;
}

/**
 * `/turnstile/tick`: the box inside the cross-origin frame of the `late` challenge. It clears the parent challenge with
 * a message, because a cross-origin frame cannot touch the page around it. Its checkbox sits at 34 x, 44 y of the frame.
 */
/** The four generic-engine pages: no host adapter handles them, so the engine must find the stream itself. */
const GEN_CSS = `html,body{margin:0;background:#0b0b0f;color:#e6e6ee;font:14px system-ui,sans-serif}
#v{display:block;width:1280px;height:720px;background:#000}`;
const genShell = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>${GEN_CSS}</style></head><body>${body}</body></html>`;

/** Split a playlist body into its URI lines (shared by the two player pages). */
const GEN_SEGMENTS_JS = `
function segments(media) { return media.split('\\n').map(function (l) { return l.trim(); }).filter(function (l) { return l && l.charAt(0) !== '#'; }); }`;

/** `/gen/hls/<id>`: the stream starts only from page code; the html holds no playlist link. */
function genHlsPage(id) {
  return genShell(`Player ${id}`, `<video id="v" muted playsinline></video>
<div id="state">loading</div>
<script>
${GEN_SEGMENTS_JS}
var base = '/hls/${id}';
setTimeout(async function () {
  var master = await (await fetch(base + '/master.m3u8')).text();
  var media = await (await fetch(base + '/' + segments(master)[0])).text();
  var list = segments(media);
  var count = 0;
  for (var i = 0; i < list.length; i++) { await (await fetch(base + '/v0/' + list[i])).arrayBuffer(); count++; }
  document.getElementById('state').textContent = 'playing ' + count + ' segment(s)';
}, 1200);
</script>`);
}

/** `/gen/blob/<id>`: the page builds a blob from the segments and plays that, so the video src never names the host. */
function genBlobPage(id) {
  return genShell(`Player ${id}`, `<video id="v" muted playsinline></video>
<div id="state">loading</div>
<script>
${GEN_SEGMENTS_JS}
var base = '/hls/${id}';
setTimeout(async function () {
  var master = await (await fetch(base + '/master.m3u8')).text();
  var media = await (await fetch(base + '/' + segments(master)[0])).text();
  var list = segments(media);
  var parts = [];
  for (var i = 0; i < list.length; i++) parts.push(await (await fetch(base + '/v0/' + list[i])).arrayBuffer());
  var blob = new Blob(parts, { type: 'video/mp2t' });
  document.getElementById('v').src = URL.createObjectURL(blob);
  document.getElementById('state').textContent = 'blob ' + blob.size + ' bytes';
}, 1200);
</script>`);
}

/** `/gen/parts/<id>`: the player url is built from two parts in the page code, so no whole url sits in the html. */
function genPartsPage() {
  return genShell('Player with parts', `<video id="v" muted playsinline></video>
<div id="state">loading</div>
<script>
var head = '/medi', tail = 'a/';
setTimeout(function () {
  var id = location.pathname.split('/').pop();
  var v = document.getElementById('v');
  v.src = head + tail + id + '.mp4';
  v.play().catch(function () {});
  document.getElementById('state').textContent = 'started';
}, 900);
</script>`);
}

/** `/gen/none/<id>`: a page with text and one JSON call, and no video anywhere. The engine must say so. */
function genNonePage(id) {
  return genShell(`No player ${id}`, `<h1>Download ${id}</h1>
<p>This page has no player. The file is not ready yet.</p>
<script>fetch('/api/source?imdb=tt0000000').catch(function () {});</script>`);
}

function turnstileTickPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Turnstile</title>
<style>html,body{margin:0;background:#17171f;color:#ddd;font:13px system-ui,sans-serif}
#tick{position:absolute;left:34px;top:44px;width:24px;height:24px;border:2px solid #555;border-radius:4px;background:#0b0b0f;cursor:pointer}
#label{position:absolute;left:68px;top:46px}</style></head><body>
<div id="tick" role="checkbox" aria-label="Verify you are human"></div>
<div id="label">Verify you are human</div>
<script>
document.getElementById('tick').addEventListener('click', function () {
  this.style.background = '#2e7d32';
  parent.postMessage('fixture-tick', '*');
});
</script></body></html>`;
}

/** `/turnstile/box`: a Turnstile-shaped box inside its own frame, from another origin. It reports every press and every
 * click to the page around it, because a frame from another origin cannot touch that page itself. */
function turnstileBoxPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Turnstile</title>
<style>html,body{margin:0;background:#fff;color:#222;font:13px system-ui,sans-serif}
#tick{position:absolute;left:34px;top:44px;width:24px;height:24px;margin:0;border:2px solid #555;cursor:pointer}
#label{position:absolute;left:68px;top:46px}</style></head><body>
<input type="checkbox" id="tick" aria-label="Verify you are human">
<div id="label">Verify you are human</div>
<script>
var tick = document.getElementById('tick');
tick.addEventListener('mousedown', function () { parent.postMessage('fixture-press', '*'); });
tick.addEventListener('click', function () { parent.postMessage('fixture-tick', '*'); });
</script></body></html>`;
}

/**
 * `/block/<id>`: a video host page whose FIRST answer is a 403 with a Cloudflare-shaped challenge, whose tick box sits in
 * an inline frame. A click on the box sets the cookie and reloads; with the cookie the same URL answers the link page.
 */
function blockChallengePage(id) {
  const frameDoc = `<input type="checkbox" id="tick" aria-label="Verify you are human"
 style="position:absolute;left:34px;top:44px;width:24px;height:24px;margin:0;cursor:pointer">
<div style="position:absolute;left:68px;top:46px;font:13px system-ui,sans-serif">Verify you are human</div>
<script>document.getElementById('tick').addEventListener('click', function () {
  document.cookie = 'fixture_block=1; path=/';
  parent.location.reload();
});</script>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Just a moment...</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage">
  <div id="challenge-stage">
    <iframe title="Challenge" style="position:absolute;left:560px;top:300px;width:300px;height:100px;border:0"
      srcdoc="${escapeHtml(frameDoc)}"></iframe>
  </div>
</div>
</body></html>`;
}

/** `/block/<id>` after the challenge: the normal link page, which holds the file link the extraction reads. */
function blockLinkPage(id) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture link ${escapeHtml(id)}</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage"><h1>Download ${escapeHtml(id)}</h1>
<a id="file" href="/file/${encodeURIComponent(id)}.mp4">Download the file</a></div>
</body></html>`;
}

/**
 * `/scaled/<key>`: a challenge page whose tick box sits in a frame wrapped in a CSS transform: `scaled…` is scaled to 0.5,
 * `scaled2…` to 2. The frame's page rect is then not its own layout size, which is the case that made a curved move end
 * on the right CSS point while the click went down somewhere else.
 */
function scaledChallengePage(id, origin) {
  const factor = /^scaled2/i.test(id) ? 2 : 0.5;
  const left = factor === 2 ? 300 : 560;
  const top = factor === 2 ? 150 : 300;
  const src = `${origin.replace("127.0.0.1", "localhost")}/turnstile/box`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Just a moment...</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage">
  <div id="challenge-stage"></div>
  <div id="scaled" style="position:absolute;left:${left}px;top:${top}px;width:300px;height:100px;transform:scale(${factor});transform-origin:0 0">
    <iframe title="Challenge" src="${src}" style="width:300px;height:100px;border:0"></iframe>
  </div>
</div>
<script>
addEventListener('message', function (e) {
  if (e.data !== 'fixture-tick') return;
  document.cookie = 'fixture_scale=1; path=/';
  location.reload();
});
</script></body></html>`;
}

/** `/scaled/<key>` once the box was clicked: the page the browser then works on, with a real video element. */
function scaledPlainPage(id) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture ${escapeHtml(id)}</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage"><video controls width="1280" height="720" src="/file/${encodeURIComponent(id)}.mp4"></video></div>
</body></html>`;
}

/** `/blocked/<id>`: the challenge text never goes away and no player ever appears. */
function blockedPage(id) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Fixture blocked ${escapeHtml(id)}</title>
<style>${STAGE_CSS}</style></head><body>
<div id="stage"><div id="checking">Checking your browser...</div></div>
</body></html>`;
}

/** Parse `Range: bytes=…`. Returns null for no/other ranges, "invalid" for a range outside the file. */
export function parseByteRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return "invalid";
  return { start, end: Math.min(end, size - 1) };
}

export async function startFixtureHost(opts = {}) {
  const fileBytes = opts.fileBytes ?? DEFAULTS.fileBytes;
  const media = opts.media ?? DEFAULTS.media;
  const data = media === "video" ? await videoBytes(fileBytes) : fixtureBytes(fileBytes);
  // With a real video the HLS endpoints serve a real set; otherwise they serve fake transport bytes.
  const hls = media === "video" ? await hlsSet(data).catch(() => null) : null;
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  const startedAt = Date.now();
  const requests = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.invalid");
    const pathName = decodeURIComponent(url.pathname);
    requests.push({ method: req.method, path: pathName, at: Date.now() - startedAt, range: req.headers.range ?? null });

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
      return res.end("method not allowed");
    }

    const segments = pathName.split("/").filter(Boolean);
    const kind = segments[0];
    // `/file/<id>` and `/file/<id>.mp4` are the same file: the pages ask for the .mp4 name a real host would use.
    const id = (segments[1] ?? "abc").replace(/\.mp4$/i, "");

    // The source site's own landing page. With `challenge=1` it carries a click-only challenge: the endpoint answered
    // 302 to here, and only a click in the tick box clears it.
    if (!kind) {
      const to = url.searchParams.get("to") ?? "/";
      const html =
        url.searchParams.get("challenge") === "1"
          ? rootChallengePage(to)
          : '<!doctype html><html><head><meta charset="utf-8"><title>Fixture source</title></head><body><h1>Fixture source</h1></body></html>';
      const body = Buffer.from(html, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length });
      return res.end(body);
    }

    if (kind === "api" && segments[1] === "source") {
      const imdb = url.searchParams.get("imdb") ?? "tt0000000";
      const body = JSON.stringify({ servers: [{ name: "Fixture", key: imdb, quality: "720p" }] });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      return res.end(body);
    }

    // The source link call behind a challenge: a challenge page until the session clears it, then the link JSON.
    if (kind === "api" && segments[1] === "l") {
      const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
      const key = url.searchParams.get("key") ?? "";
      // A key that starts with "redir": the endpoint answers 302 to the site root, whose challenge clears only on a click.
      if (/^redir/i.test(key) && !/(?:^|;\s*)fixture_clear=1/.test(req.headers.cookie ?? "")) {
        res.writeHead(302, { Location: `/?challenge=1&to=${encodeURIComponent(req.url ?? "/api/l")}`, "Cache-Control": "no-store" });
        return res.end();
      }
      if (!/(?:^|;\s*)fixture_clear=1/.test(req.headers.cookie ?? "")) {
        const apiPath = `${req.url ?? "/api/l"}`;
        // `gate=1`, or a key that starts with "gate": the challenge clears only on a click (the row waited for it).
        // A key that starts with "self": a spinner-only interstitial with no widget, which clears itself after 8 s.
        // A key that starts with "round": the first round of clicks does nothing, and a later round clears it.
        const gate =
          url.searchParams.get("gate") === "1" || /^gate/i.test(key)
            ? "1"
            : /^manual/i.test(key)
              ? "manual"
              : /^self/i.test(key)
                ? "self"
                : /^round/i.test(key)
                  ? "rounds"
                  : /^forever/i.test(key)
                    ? "forever"
                    : /^stuck/i.test(key)
                      ? "stuck"
                      : /^dw/i.test(key)
                    ? "deadw"
                    : /^stubborn/i.test(key)
                      ? "stubborn"
                    : /^later/i.test(key)
                        ? "later"
                        : /^late/i.test(key)
                          ? "late"
                          : "";
        const body = Buffer.from(sourceChallengePage(apiPath, origin, gate), "utf8");
        res.writeHead(403, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": body.length,
          "cf-mitigated": "challenge",
          "Cache-Control": "no-store",
        });
        return res.end(body);
      }
      const wanted = (key || "abZBM").replace(/[^a-z0-9_-]/gi, "") || "abZBM";
      const body = JSON.stringify([{ link: `${origin}/v/${wanted}`, host: "luluvdoo.com", host_id: 68 }]);
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      return res.end(body);
    }

    if (kind === "gen") {
      const variant = segments[1] ?? "none";
      const id = segments[2] ?? "abc";
      const html =
        variant === "hls" ? genHlsPage(id) : variant === "blob" ? genBlobPage(id) : variant === "parts" ? genPartsPage() : genNonePage(id);
      const body = Buffer.from(html, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      return res.end(body);
    }

    // A real HLS set: master, one variant, then either the ffmpeg segments or fake transport bytes.
    if (kind === "hls") {
      const file = segments[segments.length - 1] ?? "";
      if (hls && hls.has(file)) {
        const body = hls.get(file);
        const type = file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t";
        res.writeHead(200, { "Content-Type": type, "Content-Length": body.length, "Cache-Control": "no-store" });
        return res.end(body);
      }
      if (file === "master.m3u8") {
        const body = Buffer.from(
          '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"\nv0/index.m3u8\n',
          "utf8",
        );
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": body.length, "Cache-Control": "no-store" });
        return res.end(body);
      }
      if (file === "index.m3u8") {
        let text = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n';
        for (let i = 0; i < 4; i++) text += `#EXTINF:2.000,\nseg${i}.ts\n`;
        text += '#EXT-X-ENDLIST\n';
        const body = Buffer.from(text, "utf8");
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": body.length, "Cache-Control": "no-store" });
        return res.end(body);
      }
      if (/^seg\d+\.ts$/.test(file)) {
        const body = fixtureBytes(64 * 1024);
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": body.length, "Cache-Control": "no-store" });
        return res.end(body);
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("not found");
    }

    if (kind === "turnstile" && segments[1] === "tick") {
      const body = Buffer.from(turnstileTickPage(), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      return res.end(body);
    }

    // The box inside its own frame: the page around it hears each press and each click as a message.
    if (kind === "turnstile" && segments[1] === "stubborn") {
      const body = Buffer.from(turnstileStubbornPage(), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      return res.end(body);
    }

    if (kind === "turnstile" && segments[1] === "box") {
      const body = Buffer.from(turnstileBoxPage(), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      return res.end(body);
    }

    // A video host page that answers 403 with a challenge first: the same URL is the link page once the cookie is set.
    if (kind === "block") {
      const cleared = /(?:^|;\s*)fixture_block=1/.test(req.headers.cookie ?? "");
      const body = Buffer.from(cleared ? blockLinkPage(id) : blockChallengePage(id), "utf8");
      res.writeHead(cleared ? 200 : 403, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": body.length,
        "Cache-Control": "no-store",
        ...(cleared ? {} : { "cf-mitigated": "challenge" }),
      });
      return res.end(body);
    }

    // The challenge whose tick box sits in a scaled frame: the page around it clears on the frame's own message.
    if (kind === "scaled") {
      const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
      const cleared = /(?:^|;\s*)fixture_scale=1/.test(req.headers.cookie ?? "");
      const body = Buffer.from(cleared ? scaledPlainPage(id) : scaledChallengePage(id, origin), "utf8");
      res.writeHead(cleared ? 200 : 403, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": body.length,
        "Cache-Control": "no-store",
        ...(cleared ? {} : { "cf-mitigated": "challenge" }),
      });
      return res.end(body);
    }

    if (kind === "v" || kind === "blocked") {
      const html =
        kind === "blocked" ? blockedPage(id) : url.searchParams.get("gate") === "1" ? gatePage(id) : autoPage(id);
      const body = Buffer.from(html, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      return res.end(body);
    }

    if (kind === "file" || kind === "media") {
      const total = data.length;
      const range = parseByteRange(req.headers.range, total);
      if (range === "invalid") {
        res.writeHead(416, { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes", "Content-Type": "text/plain" });
        return res.end("range not satisfiable");
      }
      if (range) {
        const chunk = data.subarray(range.start, range.end + 1);
        res.writeHead(206, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Content-Length": chunk.length,
          "Content-Range": `bytes ${range.start}-${range.end}/${total}`,
        });
        return req.method === "HEAD" ? res.end() : res.end(chunk);
      }
      res.writeHead(200, { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": total });
      return req.method === "HEAD" ? res.end() : res.end(data);
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULTS.port, opts.host ?? DEFAULTS.host, resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : STANDALONE_PORT;
  const origin = `http://${opts.host ?? DEFAULTS.host}:${port}`;

  return {
    origin,
    port,
    /** "pattern" (deterministic bytes) or "video" (a real MP4, padded to `fileBytes`). */
    media,
    fileBytes: data.length,
    sha256,
    /** Every request the browser made, in order: a test can assert what the page asked for. */
    requests,
    pageUrl: (id = "abc", variant = {}) => {
      const q = new URLSearchParams(variant).toString();
      return `${origin}/v/${encodeURIComponent(id)}${q ? `?${q}` : ""}`;
    },
    fileUrl: (id = "abc") => `${origin}/file/${encodeURIComponent(id)}.mp4`,
    blockedUrl: (id = "abc") => `${origin}/blocked/${encodeURIComponent(id)}`,
    sourceUrl: (imdb = "tt0000000") => `${origin}/api/source?imdb=${encodeURIComponent(imdb)}`,
    /** The link call behind a challenge: HTML until the session clears it, then the link JSON. */
    linkUrl: (key = "abZBM") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /** The link call whose challenge clears ONLY on a click: the source call that must pause a row. */
    gatedLinkUrl: (key = "abZBM") => `${origin}/api/l?gate=1&key=${encodeURIComponent(key)}`,
    /** The link call behind a spinner-only interstitial: no widget at all, and it clears itself after about 8 s. */
    selfLinkUrl: (key = "self1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /**
     * The source page whose Box the automatic path can never find: it clears only on a click at 50 % / 40 % of the frame,
     * which is the spot the owner saves as a source calibration.
     */
    manualLinkUrl: (key = "manual1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /** The link call whose first round of clicks does nothing: only a later round (8 s on) clears it. */
    twoRoundLinkUrl: (key = "round2") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /**
     * The link call that shows a spinner first and mounts its tick box about 5 s later, inside a cross-origin frame: the
     * page the owner met on his own box, where the row never clicked.
     */
    lateLinkUrl: (key = "late1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /** The four generic-engine pages: no adapter handles this host, so the generic engine must find the stream. */
    genHlsUrl: (id = "hls1") => `${origin}/gen/hls/${encodeURIComponent(id)}`,
    genBlobUrl: (id = "blob1") => `${origin}/gen/blob/${encodeURIComponent(id)}`,
    genPartsUrl: (id = "parts1") => `${origin}/gen/parts/${encodeURIComponent(id)}`,
    genNoneUrl: (id = "none1") => `${origin}/gen/none/${encodeURIComponent(id)}`,
    /** The same page, but the box arrives after the browser's first look: only a wait that looks again clicks it. */
    laterLinkUrl: (key = "later1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /**
     * The link call whose loading icon never stops turning while the tick box sits there, clickable: the shape of the
     * owner's own `/l` page, where a wait for the spinner to stop never clicked anything.
     */
    foreverSpinLinkUrl: (key = "forever1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /** The link call that never shows a tick box and never clears: the honest "nothing was clicked" case. */
    stuckLinkUrl: (key = "stuck1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /**
     * A video host page whose first answer is a 403 with a Cloudflare challenge (its tick box sits in a frame), and which
     * answers the normal link page once that box is clicked: the block that must be met before any extraction.
     */
    blockLinkUrl: (key = "block1") => `${origin}/block/${encodeURIComponent(key)}`,
    /**
     * The challenge page whose tick box sits in a frame scaled to 0.5 (`scaled…`) or to 2 (`scaled2…`): the page rect and
     * the frame's own layout size disagree, which is the coordinate case that made a click miss the box.
     */
    scaledLinkUrl: (key = "scaled1") => `${origin}/scaled/${encodeURIComponent(key)}`,
    /**
     * The source page whose spinner never stops above a box that ignores its first two presses: only a run that presses
     * more than once clears it.
     */
    deadWidgetLinkUrl: (key = "dw1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /**
     * The source page whose tick box ignores a plain and an off-centre press and takes a Space press or a held press:
     * the escalation order is proved by the box ticking, and by the row naming the step that did it.
     */
    stubbornWidgetLinkUrl: (key = "stubborn1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    /** The link call that 302s to the site root, where a click-only challenge waits: the redirected-endpoint case. */
    redirectedLinkUrl: (key = "redir1") => `${origin}/api/l?key=${encodeURIComponent(key)}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = await startFixtureHost({ port: STANDALONE_PORT, media: process.env.FIXTURE_MEDIA === "video" ? "video" : "pattern" });
  console.log(`fixture host on ${host.origin}`);
  console.log(`  page    ${host.pageUrl("abc")}`);
  console.log(`  gate    ${host.pageUrl("abc", { gate: "1" })}`);
  console.log(`  blocked ${host.blockedUrl("abc")}`);
  console.log(`  file    ${host.fileUrl("abc")} (${host.fileBytes} bytes, sha256 ${host.sha256})`);
  console.log(`  source  ${host.sourceUrl("tt0000000")}`);
  console.log(`  link    ${host.linkUrl("abZBM")}  (a challenge page until the session clears it)`);
}
