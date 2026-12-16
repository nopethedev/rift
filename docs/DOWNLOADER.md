# Video-host downloader

This document explains the downloader for file hosts (Voe, Streamtape, DoodStream). It opens the host page in a real
browser, gets past the JavaScript / Cloudflare check, records the video stream the player asks for, and hands that stream
to the normal Rift download manager. The file then goes through the same library import as a torrent: TMDB match,
subtitles, scan.

The downloader is **admin only** and **optional**. Rift builds and runs without it. Without the Python sidecar the
wizard shows "engine not installed" and every other feature works.

**The operator pastes only the host page URL.** That is the whole point: no stream link, no token, no manifest and no
header is known in advance. The engine opens the page, finds the stream the player asks for, and builds the request
headers itself. The wizard never asks for anything else.

## Legal note

Use this only for content that you own or that you have a licence to download. Passing a host's technical check does not
give you the right to copy the video. You are responsible for what you download.

## How it works

```
admin wizard  ──POST /api/admin/downloads/host (resolve)──►  resolveHostUrl
                                                              │
                        ┌─────────────────────────────────────┤
                        ▼                                     ▼
             capturePage (engine.ts)                 adapter.pick(ctx)
             spawns scripts/camoufox/capture.py       (pure function: page HTML +
             Camoufox opens the page, solves the      recorded requests → ResolvedStream)
             challenge, records media requests  ◄─────┘
                        │
                        ▼
             HLS master → best variant (resolve.ts), headers kept server-side
                        │
admin wizard  ──POST (start)──►  ffmpeg -c copy  ──►  <downloadDir>/<name>/<name>.mkv
                        │
                        ▼
             Download row (infoHash "web:<sha1>", magnet "webdl:<pageUrl>")
                        │
                        ▼
             importDownload(id) → library file, TMDB match, subtitles
```

1. **Capture.** `src/server/webdl/engine.ts` spawns `scripts/camoufox/capture.py` with a JSON job on stdin. The script
   launches Camoufox (patched Firefox with a realistic fingerprint), does a short human-like mouse move / scroll, waits
   for the challenge, clicks the Turnstile checkbox when it appears, then presses play if needed. Every request whose URL
   looks like media (`.m3u8`, `.mpd`, `.mp4`, `.m4v`, `.webm`, `.ts`) is written to stdout as one NDJSON `request` line,
   with the request headers and, for playlists, the playlist body.
2. **Pick.** The adapter for the host reads that plain data and returns a `ResolvedStream`: the HLS master (preferred) or
   the direct MP4, plus the headers needed to fetch it again (`Referer`, `Origin`, `Cookie`, `User-Agent`).
3. **Expand.** For HLS, `resolve.ts` fetches the master manifest with those headers, parses the variants, and picks the
   best one (highest resolution, then bandwidth). It also reads the duration and checks for `#EXT-X-ENDLIST` to detect a
   live stream.
4. **Download.** `src/server/webdl/manager.ts` runs FFmpeg with `-c copy` (no re-encode) into
   `<downloadDir>/<name>/<name>.mkv`. Progress and speed go to the `Download` row, so the existing downloads page shows
   the job.
5. **Import.** When FFmpeg exits, `importDownload(id)` from `src/server/library/importer.ts` moves the file into the
   library, matches it to TMDB, and fetches subtitles, exactly like a finished torrent.

Cookies never go to the browser. `resolve` stores the stream and its headers in a server-side map for 15 minutes under a
UUID; the wizard gets only the header names.

## The source `/l` challenge uses cfsolve first (2026-12-16)

The catalogue embed page (`WEB_DL_SOURCE_EMBED`) is **off by default**: it runs on the catalogue host, carries
popup ads, and its inner iframe must not be tried ahead of the protected `/l` call. `WEB_DL_SOURCE_EMBED=on` re-enables
the old embed path (the code stays behind that flag).

The source API's protected `/l` call is tried first with [cfsolve](https://github.com/chris124567/cfsolve) (MIT), the
Rust Cloudflare solver. `docker/webdl/Dockerfile` builds its `challenge` CLI in a throwaway
`rust:1.98.0-bookworm` stage from pinned commit `044267b64ebf52c35fd0e8d1779e701b4d8a45cc` and copies the binary to
`/usr/local/bin/cfsolve`, its Safari profile and answers to `/opt/cfsolve/profiles/`, and its licence to
`/opt/cfsolve/LICENSE`. The Rust toolchain, CMake, LLVM and BoringSSL stay in that builder stage and never reach the
runtime image.

How one `/l` call runs:

1. A direct request (with any cleared session cookie, else none) checks whether the endpoint answers JSON or a
   Cloudflare 403 challenge (or a widget page).
2. On a challenge, Rift runs `cfsolve --page <url> <empty-dir> --solve --fingerprint /opt/cfsolve/profiles/safari-26-ios.json`
   (plus `--proxy <proxy>` when a source proxy is set), with the profile's Safari User-Agent. cfsolve fetches the
   challenge page, clears it and prints `cf_clearance=<value>` (a Turnstile widget page prints the token instead).
3. cfsolve saves the protected page it reached after the clearance form as `cleared.html`; when that body is the JSON
   answer, Rift uses it directly and sends no second request. Otherwise Rift fetches the real `/l` URL again with that
   cookie (or `&token=<token>` for a widget) and the **same** User-Agent and IP: through the same proxy via `curl` when
   a proxy is configured, else with the plain fetch. The JSON is read exactly as before and cached for the link TTL.
4. If cfsolve is missing, off, or fails, the row and log say `cfsolve: failed (...)` (or `cfsolve: skipped (...)`) and
   the existing browser + EzSolver path runs unchanged; a later success keeps the cfsolve result in the row. The
   cfsolve result comes first in a failed row and in the clearance step, so the 300-character row cut never hides it.

Log and row lines to look for:

- Container log at startup and at the top of `/admin/test`: `cfsolve: installed (/usr/local/bin/cfsolve, commit 044267b,
  profile safari-26-ios.json)` (or `cfsolve: not installed (...)`).
- Per call: `[webdl] source: solver: cfsolve: clearance ok`, `cfsolve: token ok`, or `cfsolve: failed (...)`.
- The row's clearance step: `challenge cleared by cfsolve in N s · cfsolve: clearance ok`; a fallback row shows
  `cfsolve: failed (...)` in the row, the clearance step and the stopped rows.

Settings: `WEB_DL_CFSOLVE=off` (or `WEB_DL_SOLVER=off`) skips cfsolve; `CFSOLVE_BIN` and `CFSOLVE_PROFILE` override
its paths; `CFSOLVE_TIMEOUT_S` (default 60, clamped 5–180) bounds one run. A source proxy (`WEB_DL_PROXY` or
`WEB_DL_PROXY_<HOST>`) is passed to cfsolve and used by `curl` for the refetch, so the clearance cookie comes from the
same address. `WEB_DL_SOURCE_EMBED=off` is set in the image; `on` restores the embed-first path.

## The Turnstile token comes from EzSolver (2026-12-14)

Rift used to clear a Cloudflare challenge with its own clicker: a curved pointer path, a press ladder, a read-back of the
box, reloads and retries. **That is gone.** A challenge is now cleared by a Turnstile token for the page's real sitekey,
minted by [EzSolver](https://github.com/ismoiloffS/EzSolver) (MIT, a real Google Chrome over `nodriver`) and injected into
the page we already have open. No paid solving API, and no NopeCHA key, is needed for Turnstile.

### What was removed, and what stayed

Removed from `scripts/camoufox/capture.py` (39 functions, about 1 250 lines): `solve_challenge`'s click cadence and its
retry loop; the bezier path (`curved_path`, `path_step_delay`, `pointer_target`, `click_onto`); the press ladder and its
proof (`hold_click`, `key_press_box`, `frame_press`, `os_press`, `xdotool`, `press_geometry`, `click_truth`,
`truth_sentence`, `press_evidence`); the aim recorder and its pictures (`aim_record`, `aim_shot`, `aim_mark`,
`challenge_debug_dir`, `element_at`, `pixel_facts`); the reload-between-rounds (`reload_page`, `watch_between_clicks`),
and the helpers that only those used. The sidecar no longer clicks a Turnstile box at all.

Removed tests (they proved the removed code, not the app): `scripts/camoufox/test_aim.py`,
`src/server/webdl/challenge-aim.test.ts`, `spinner-motion.test.ts`, `spinner-motion.live.test.ts`,
`calibrate-late-box.live.test.ts`, `source-self-challenge.live.test.ts`. Two `/admin/test` checks went with them
("Scaled frame", "A box that ignores the first presses"); "Cloudflare challenge with a tick box" and "A 403 with a
Turnstile" now prove the classification and the 403-first order, not a click.

**Kept, untouched:** the 403/`cf-mitigated` check before any extraction, the per-host source routes, the link cache and
the one-week source TTL, the per-host saved calibrations (still savable and deletable), the live frames, the VNC click,
the spinner/box classification, the fingerprint and the humanized pointer (the pointer ring still moves and still shows
in the frames). A saved click for a host still goes first, and a source call still gets it after the automatic attempt.

### How a challenge is cleared now

1. `capture.py` classifies the page (a tick box, a spinner that clears itself, an image grid) and says so in the row.
2. It reads the page's **own sitekey**, in this order: a `[data-sitekey]` element, the challenge iframe's URL, then
   `window._cf_chl_opt`.
3. It asks the local service: `POST /solve {"sitekey", "siteurl": <the page's URL>, "timeout"}`. The answer is
   `{"token", "elapsed"}` or HTTP 500 `{"error"}`.
4. It writes the token into the page's own `cf-turnstile-response` field(s), fires the widget's `data-callback` when the
   page names one, and submits the page's own form. Then it waits for the challenge to go, the clearance cookie to
   appear, or the budget to end.
5. Four different sentences, one for each way it can fail: no sitekey readable, the service not answering, the service
   answering with an error (its own words), or a token that did not clear the page. Every one of them ends the row at the
owner's click card, as before.

### Why the token is injected, and not carried by a cookie

| Path | Verdict |
| --- | --- |
| **Inject the token into the page we already have open** | **Chosen.** The page keeps its own Camoufox session, its cookies and its fingerprint; only the token crosses from Chrome. |
| Reuse EzSolver's Chrome profile so the clearance cookie comes with it | Rejected: EzSolver's browser is Chrome, ours is Camoufox/Firefox. A `cf_clearance` cookie belongs to the browser, the IP and the user agent that solved it, so it cannot move between two different browsers. |
| Solve the real target page inside EzSolver's Chrome and then drive that browser | Rejected: it would throw away Camoufox's fingerprint, the live frames, the VNC click and the per-host saved clicks, and the host session would live in a browser Rift does not control. |

**This path is not proven against a real host from this machine.** There is no Chrome, no display and no route to a
video host here. What was run is listed under [Checks](#checks-2026-12-14); the first real proof is the owner's next VPS
run. If that run still fails, the row now says what the service answered and what the page did, and it stops at the
click card instead of looping.

### The service, its settings and its licensing

The service runs inside the video-host container, on the loopback only (never published, no `EXPOSE`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `EZ_SOLVER_PORT` | `8191` | The port the service listens on (also passed as `PORT`, which is what upstream reads). |
| `EZ_SOLVER_URL` | `http://127.0.0.1:8191` | Where the sidecar and the app find it. Set it to reach a service on another box. |
| `EZ_SOLVER_TIMEOUT_S` | `60` | How long one solve may take, clamped to 10–180 s. The old click budget (`WEB_DL_SOURCE_CHALLENGE_MS`) no longer clicks anything; this is the time a token gets. |
| `EZ_SOLVER_HEALTH_S` | `2` | How long a `/health` check may take, clamped to 1–10 s. |
| `EZ_SOLVER_MAX_RESTARTS` | `3` | How many times `supervise.py` restarts the service in the container's life, clamped to 0–10. After the cap it says so once and stops; the downloader keeps working without it. |
| `EZ_SOLVER_READY_S` | `90` | How long the entrypoint waits for `/health` before it starts the app anyway. |
| `EZ_SOLVER_NO_SANDBOX` | `1` in the image | Rift's one patch to `solver.py`: Chrome runs without its sandbox, which a container without user namespaces needs. |
| `WEB_DL_SOLVER` | unset (on) | `off` turns the token path off: a stuck challenge goes straight to the owner's click. |
| `CHROME_PATH` | `/usr/bin/google-chrome-stable` | The Chrome the service drives. |

- The service is a separate process: **a dead one costs a row a sentence, never the whole worker.** The client checks
  `/health` first (2 s), every solve has a timeout, and a 500 is a normal failure whose text goes into the row.
- `/admin/test` shows one line for it: `solver: healthy (0 solving, 0 queued) at http://127.0.0.1:8191`, or why not.
- **`WEB_DL_HEADLESS` now means the Camoufox page browser only.** The solver's Chrome always needs a display, and it
  starts its own Xvfb on `:99` when `DISPLAY` is unset. In headed mode the entrypoint starts Xvfb first, and the service
  reuses it. The VNC lines are unchanged.
- Licensing: EzSolver is MIT. Its `LICENSE` sits in `scripts/ezsolver/LICENSE`, `scripts/ezsolver/VENDORED.md` names the
  upstream commit (`5eefb00`) and the one patch, and [CREDITS.md](../CREDITS.md) names it with the others. `nodriver` is
  pinned in `docker/webdl/base.Dockerfile`.
- The image grew: the base tag is now `rift-webdl-base:3` (base 3 is the first with Chrome and `nodriver`). The Chrome
  package alone is 152 MB to download and about 460 MB installed, so expect the base to be roughly 3.5 GB.

### Checks (2026-12-14)

| Check | Command | Result |
| --- | --- | --- |
| Types | `npx tsc --noEmit` | 0 |
| Webdl suite | `npx vitest run src/server/webdl src/app/admin/test` | see the commit message |
| Solver client | `python3 scripts/ezsolver/test_solver.py` | healthy, 500, unreachable, timeout, restart cap: all five |
| Frames | `python3 scripts/camoufox/test_frames.py` | the recovery checks ran; the browser part needs Camoufox |
| Sidecar syntax | `python3 -m py_compile scripts/camoufox/capture.py` | 0 |
| Entrypoint | `sh -n docker/webdl/entrypoint.sh` | 0 |

## The rows say what really happened (2026-12-12)

Every failed row used to say **"the browser exited without a result"**. That sentence hid the cause. It is gone. A failed
row now carries the real ending: the sidecar exit code and its signal, the stage it reached, the display it had, whether the
browser process started, and the last 20 lines of the sidecar's stderr. The same sentence goes to `/admin/test`, and the
stderr tail is also written into the row note, so nothing is dropped.

What the new errors look like (real text from this build):

```
sidecar exited 137 (SIGKILL — likely out of memory: the container killed it) before stage extraction at https://…
— display: :99 (headed); the browser started — stderr: Killed

sidecar exited 134 (SIGABRT — the browser crashed (abort)) before stage nav at https://…
— display: not set (headless); the browser did not start — stderr: …

sidecar exited 1 before stage nav at http://…/ — display: not set (headless); the browser did not start
— stderr: Traceback (most recent call last): |   File "capture.py", line 82 … | TypeError: not enough arguments for format string
```

- `137` / `SIGKILL` → named as **out of memory**: the container killed it.
- `134` / `SIGABRT`, `139` / `SIGSEGV` → named as **a crash**.
- A negative code (`-9`) and `137` mean the same death; both are named by signal.
- A sidecar that dies before it reported any stage says `before stage nav`: navigation is always the first step.
- The display line says `not set (headed)` when a headed browser was asked for and no `DISPLAY` was there.

To see all of it in one block, run the doctor on the server (one command, it prints the display, the browser, memory, disk
and a real 5 second browser start):

```bash
WEB_DL_HEADLESS=false docker exec rift npm run webdl:doctor
```

The image starts Xvfb itself when `WEB_DL_HEADLESS=false`, and its boot line names the display the browser will use
(`headed mode: Xvfb on :99 (1280x800x24)`).

## The source API is behind Cloudflare too (2026-12-12)

`primesrc.me/api/v1/l?key=…` now answers a challenge page, so the source fetch uses the same cleared session as the host
pages. An HTML challenge body (Cloudflare, Turnstile, "Just a moment", "Attention Required", a JS-only gate) is never
parsed as JSON and never reported as "not JSON":

- the owner's saved click for that source host goes down first, inside the browser;
- a stall can be handed to the owner, exactly like a host page;
- the API call is retried **once** with the cookies that cleared session exported, for that host only;
- the cleared JSON answer is cached for the link TTL (`WEB_DL_LINK_TTL_MS`, 5 minutes by default);
- a challenge page is never cached.

Proven on the fixture host, which now answers `/api/l?key=…` with a Cloudflare-shaped challenge page (403,
`cf-mitigated: challenge`, `<title>Just a moment...</title>`) until the session clears it:

```
log: strategy 1: in-page fetch from the page that passed the challenge
strategy same-context: HTTP 403, 0/1 JSON answer(s); first body: <!doctype html>… <title>Just…
log: strategy 3: navigate the tab to the API URL
log: http://127.0.0.1:8899/api/l: the challenge cleared itself; asking again
strategy navigate: HTTP 200, 1/1 JSON answer(s)
cookies: fixture_clear=1
json 200 [{"link":"http://127.0.0.1:8899/v/abZBM","host":"luluvdoo.com","host_id":68}]
```

![The source API's challenge page in the browser, with the pointer ring on it](images/webdl-source-challenge-frame.jpg)

Run it yourself:

```bash
WEB_DL_LIVE=1 CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
  npx vitest run src/server/webdl/sources/source-challenge.live.test.ts
```

## Watch the browser pick the host (2026-12-12)

Frames no longer wait for a stuck challenge. While a row resolves, the sidecar sends about two small JPEG frames a second
from the source call and from the host page. The newest one is written over one file in the job's temp folder
(`<job>.frame.jpg` plus `<job>.frame.json` with the URL), the row shows it with a `live` label and the current URL, and both
files are deleted with the job (`<job>.frame.` is in the cleanup prefixes).

The pointer is drawn into the frame: a red ring, 18 px radius, 3 px stroke, that follows the mouse and fades a little after
each move. A click adds a short expanding flash, so the owner can see where the browser clicked. A click forwarded from the
owner's own frame lands at the same spot and shows the same ring.

![A live frame during a resolve: the host page with the red pointer ring](images/webdl-live-frame-ring.jpg)

## Calibrations: one page, one card, one button (2026-12-12)

- **Calibrations** is in the admin navigation, next to Downloads, always visible (`/admin/calibrations`). It lists every
  saved click with its host, pattern, purpose, when it was saved, `used N times` and a delete button, plus the line that
  says how it works: when a challenge stalls, the row gives you a live frame, you tap the spot, you press **Send this
  click**, and it is saved for that host.
- A waiting row shows a card that says **Rift needs one click**, with the frame, a tap target, the seconds left, and one
  **Send this click** button. `/admin/test` shows the same card.
- `/admin/downloads` links to the list, and a challenge failure ends with `open Calibrations to fix this host`.

## A source call that waits for your click (2026-12-12)

Before this, a row that started from a source key asked `primesrc.me/api/v1/l?key=…` on its own: the sources layer could
clear a challenge and retry, but no row-level live session came down with the call, so a stalled source page failed the row
and the owner never got the frame or the button.

Now the row's live session travels into the sources layer:

- `linkFromSourceRow(key, live)` is the only way a row asks the source for a link. It hands the source call the row's own
  browser (`session`), its frame store (`onFrame`) and its waiting card (`onHandoff`). Without a session it throws
  `source-no-session` instead of running one-shot, so no row can quietly lose its click again.
- A stalled source page opens the same card as a host page: the row says `waiting`, shows the live frame with the red ring,
  and gives the tap target and **Send this click**. The forwarded click goes into that same page, the fetch retries once in
  that cleared session, and the row carries on with the source list, then the host page.
- The click is saved like a host click: host `primesrc.me` (the page's own host name, not an adapter id), purpose
  `challenge`. The next job uses it before any automatic attempt, and its note says
  `used saved calibration for primesrc.me`. A saved click on file goes first, so that job never waits.
- When the hand-off times out, the row fails with the challenge error ending `open Calibrations to fix this host`.

Proven on the fixture host, whose `/api/l?key=gate…` answers a challenge that clears **only** on a click in its tick box:

```
✓ waits on the source challenge, takes the click, and carries on to the host page
   handoff click: 0.480 x, 0.478 y of 1280x720 on http://127.0.0.1:8899/api/l?key=gate1
   row: waiting → cleared by hand → webdl:http://127.0.0.1:8899/v/gate1 → imported
   saved: 127.0.0.1/api/* · challenge
✓ uses the saved click on the next job and never waits
   row: used saved calibration for 127.0.0.1 (no hand-off)
```

Run it yourself:

```bash
WEB_DL_LIVE=1 CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
  npx vitest run src/server/webdl/source-row.live.test.ts
```

The same row through the app itself (seeded admin, fixture host, 430 px wide, one real browser): the row waits with the
frame and the red ring, the tap places the click, **Send this click** clears the source page, and the row moves to the host
page with `cleared by hand after 13 s` as its note.

![A source row waiting for a click at 430 px: the live frame, the red ring on the tick box, and the Send this click panel](images/webdl-source-waiting-row-430.png)

![The same row after a tap: the amber marker where the click will land, and Send this click now enabled](images/webdl-source-row-tap-430.png)

![After the click went in: the panel is gone, the row is back to metadata on the host page, and the note says cleared by hand](images/webdl-source-row-after-click-430.png)

![The Calibrations page at 430 px with one saved click](images/webdl-calibrations-430.png)

## The box must fit the browser, and the endpoint is the page (2026-12-12)

Two causes were behind the owner's row. One killed the browser; the other sent it to the wrong URL.

### What killed it

A headed Camoufox under Xvfb needs about 1.5 GB of memory and 512 MB of `/dev/shm`. Docker gives `/dev/shm` **64 MB** by
default, and the browser then dies with `SIGKILL` in the middle of a resolve. The row said only that the browser did not
finish, and the second attempt made it worse: it needed the same memory again.

What changed:

- The browser gets `--disable-dev-shm-usage`, `--disable-gpu` and a bounded disk cache, so one browser fits a small box.
- One browser per row. A row holds it from the source call to the host page, and always closes it at the end.
- `WEB_DL_BROWSER_CONCURRENCY` (default **1**) caps the rows that may hold a browser; the rest wait in line with
  `waiting for a free browser · 1/1 in use`. `WEB_DL_MAX_JOBS` still caps the transfers.
- A browser start that died by `SIGKILL` is **never retried**; the row says why. Only a navigation or challenge timeout is
  retried.
- Before the first browser, the container's memory limit and `/dev/shm` are read. If the box is too small, the row fails at
  once with:

```
container too small: memory 7936 MB, /dev/shm 64 MB — a headed browser needs about 1.5 GB and --shm-size=1g. Run with --shm-size=1g --memory=2g
```

The same check is on `/admin/test` (the `container` row of the Environment block, shown before any run) and in
`npm run webdl:doctor`:

```
memory limit: 7936 MB
/dev/shm: 64 MB
box for one headed browser: container too small: memory 7936 MB, /dev/shm 64 MB — a headed browser needs about 1.5 GB and --shm-size=1g. Run with --shm-size=1g --memory=2g
browsers at once: 1 (WEB_DL_BROWSER_CONCURRENCY)
```

`docker run` needs both flags:

```bash
docker run -d --name rift \
  -p 3000:3000 -p 4100:4100 \
  --shm-size=1g --memory=3g \
  -v rift-data:/app/data -v rift-media:/media \
  ghcr.io/nopethedev/rift-webdl:main
```

`docker compose` needs the same two lines on the `web` service (both compose files in this repo have them):

```yaml
services:
  web:
    image: ghcr.io/nopethedev/rift-webdl:main
    shm_size: 1gb
    mem_limit: 3g
```

### Why the browser sat on the root

`src/server/webdl/sources/session.ts` opened `origin + "/"` as the page and then ran the endpoint as a fetch inside it, so
the live frame showed `primesrc.me/` while the request was `/api/v1/l?key=…`. A redirect to the root was treated as the
address the browser was on, and the retry could stay there.

Now:

- The browser page **is** the endpoint, path and query included. The frame label, the waiting card and every error show it
  with the key masked: `https://primesrc.me/api/v1/l?key=***`.
- A `302` to the root with a challenge is only the challenge's address. The endpoint URL is kept, and it is requested again
  once the page clears. The root is never the request.
- The row note for a source call says which URL it asked:
  `source endpoint https://primesrc.me/api/v1/l?key=*** answered a host page · cleared by hand after 5 s`.
- The row error ends with the facts a person can report: cause, endpoint (key masked), HTTP status, content type and the
  first 200 characters of the body. A challenge page is named as one:

```
challenge: unsolved after 25.0 s — cloudflare challenge on the source endpoint — click to clear (no checkbox could be clicked) · https://primesrc.me/api/v1/l?key=*** · HTTP 403 · text/html · <title>Just a moment...</title> … · open Calibrations to fix this host
```

A browser the container killed says so, and says that the retry was skipped:

```
sidecar exited no code (SIGKILL — likely out of memory: the container killed it) before stage nav at http://127.0.0.1:8899/blocked/abc — display: :98 (headed); the browser did not start — stderr: (no stderr) — not retried: the container killed the browser for memory, and one retry would need the same memory again
```

### Proof on the fixture host, with a real headed browser

The fixture's `/api/l?key=redir…` answers `302` to `/`, whose challenge clears **only** on a click in its tick box and then
stays there. The endpoint answers JSON only after that click, so the row can only continue if it asks the endpoint again.

```
✓ keeps the endpoint through the root challenge, then continues to the host page
   the endpoint http://127.0.0.1:8899/api/l?key=*** sent the browser to http://127.0.0.1:8899/?challenge=1&to=…; the endpoint is kept
   handoff: the page needs a click: waiting up to 600 s (challenge)
   handoff: cleared by hand after 5 s; the same page goes on
   api attempt 1: 1/1 JSON answer(s)
   row: source endpoint http://127.0.0.1:8899/api/l?key=*** answered a host page · cleared by hand after 5 s
   row: webdl:http://127.0.0.1:8899/v/redir1 → imported (8.0 MB, probe ok)
```

Run it yourself:

```bash
WEB_DL_HEADLESS=false DISPLAY=:99 WEB_DL_LIVE=1 CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
  npx vitest run src/server/webdl/source-endpoint.live.test.ts
```

The same row through the app (seeded admin, fixture host, headed browser under Xvfb):

![The waiting row: the live frame label shows the masked endpoint, the root challenge is on screen, and the Send this click panel is open](images/webdl-source-endpoint-waiting.png)

![After the click: the row note names the masked endpoint it fetched, and the frame label still shows it](images/webdl-source-endpoint-note.png)

![The row finished: the source list parsed, the host page downloaded, and the file imported](images/webdl-source-endpoint-done.png)

![A sidecar killed with SIGKILL: the row names the signal and says the retry was skipped](images/webdl-browser-killed.png)

![The container guard on the Test mode page: the Environment block names the 64 MB /dev/shm and the exact fix](images/webdl-box-guard-test.png)

![The container guard on a row: the row fails at once, before any browser starts](images/webdl-box-guard-row.png)

## Two Cloudflare pages: a tick box, and a spinner that clears itself (2026-12-12)

`primesrc.me` answers the source endpoint with two Cloudflare pages that look alike and are not the same. The sidecar now
names the case in plain words, waits the right amount of time for it, and puts the same words in the row and on
`/admin/test`.

| What the page shows | What the browser does | What the row says |
| --- | --- | --- |
| A tick box: a Turnstile frame, a checkbox, or `role=checkbox` | clicks it several times, waits for the page to clear, then asks the endpoint again | `challenge: a tick box is on the page — the browser's humanizer clicked it, cleared after 3.0 s` |
| Only a spinner at first: no checkbox, no frame, nothing to click | looks again every second (inside child frames too) and clicks the box the moment it appears; never clicks into an empty spinner | `challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 41.6 s`, or, when a box arrives late, `challenge: the tick box appeared on the spinner page — …` |

The case is logged as soon as the challenge page appears (`challenge page: waiting for cloudflare to clear itself (no
checkbox on the page)` in the run log, and the same line in the row). If a tick box appears later, the case changes and the
sidecar clicks it then, not before.

- **Budgets.** `WEB_DL_SOURCE_CHALLENGE_MS` (25 s) caps the click path only. `WEB_DL_SOURCE_SELF_CHALLENGE_MS` (90 s, the
  full clamp) is the wait for a page with no widget: Cloudflare's own interstitial often takes 20–40 s, and a click into a
  spinner does nothing. A host page keeps its own budget (`WEB_DL_TIMEOUT_MS`).
- **NopeCHA, said out loud.** The addon loads from `NOPECHA_EXT_PATH` (default `/opt/camoufox-addons/noptcha`) and only
  with `NOPECHA_KEY` set. The row repeats what the browser reported: `nopecha: loaded`, or
  `nopecha: not loaded (NOPECHA_KEY is not set)`, `nopecha: not loaded (no manifest.json in /opt/camoufox-addons/noptcha)`,
  `nopecha: not loaded (the addon is not in the browser)`. A missing addon is never silent again.
- **When the spinner never goes.** At 90 s, with NopeCHA loaded, the row ends with the challenge, the masked endpoint, the
  HTTP status, the body snippet and this hint:
  `hint: the container's IP address is likely flagged by cloudflare — send the browser through your own proxy with WEB_DL_PROXY, or run the downloader on your home box`.
  It is a hint, not a measured cause: the hint says "likely" because the code cannot see Cloudflare's reason.
- **Your own click still counts.** A tick-box page in a real row still opens the waiting card, and a click in the live
  frame is saved for that host as before. A spinner-only page gets no card — there is nothing to click — so it waits out
  its budget and fails with the hint. A saved click is still applied first on either page.

On `/admin/test`, two checks now prove both cases against the fixture host: **Cloudflare interstitial that clears itself**
and **Cloudflare challenge with a tick box**. Each names the case and the seconds in its own line. A real run in this box
(headed browser under Xvfb, all eight checks passed):

```
ok  Cloudflare interstitial that clears itself:
    challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 8.1 s · JSON 200 from the endpoint
ok  Cloudflare challenge with a tick box:
    challenge: a tick box is on the page — clicked it, cleared after 17.3 s · JSON 200 from the endpoint
```

```
http://127.0.0.1:8899/api/l?key=self1     a spinner only, clears itself after 8 s, then the link JSON
http://127.0.0.1:8899/api/l?gate=1&key=…  a real tick box, clears only on a click, then the link JSON
```

### The row, on a real job (2026-12-12)

Two rows started from the fixture's source key, with a headed browser. The wait is said before it ends, so the row is
never silent:

```
while it waited: challenge: waiting for cloudflare to clear itself (no checkbox on the page)

spinner row:  source endpoint http://127.0.0.1:35943/api/l?key=*** answered a host page ·
              challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 8.1 s ·
              nopecha: not loaded (no manifest.json in /opt/camoufox-addons/noptcha) ·
              challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 1.6 s

tick box row: source endpoint http://127.0.0.1:35943/api/l?key=*** answered a host page ·
              challenge: a tick box is on the page — clicked it, cleared after 3.2 s ·
              nopecha: not loaded (no manifest.json in /opt/camoufox-addons/noptcha) ·
              used saved calibration for 127.0.0.1 ·
              challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 1.6 s
```

The line after the source one is the fixture **host page**, which has its own short "Checking your browser" overlay: it is
a second, real challenge on the same row, not a repeat of the first.

The tests for this: `src/server/webdl/source-self-challenge.live.test.ts` (both rows, opt-in with `WEB_DL_LIVE=1`) and
`src/server/webdl/selfcheck.live.test.ts` (the whole `/admin/test` run).

One fix the proof found: the automatic click moved the pointer and then let the human movement take it away again, so the
click landed where the pointer was, not on the tick box. The idle movement now runs **before** the move to the box. A tick
box that a person could always click is now clicked by the browser too.

## The humanizer passes Cloudflare; NopeCHA is for the other captchas (2026-12-12)

The owner's words: *"nopecha for other captcha, humanizer for cf one"*. The split is now written into the code, not just
into a comment:

| Where | Who solves it |
| --- | --- |
| The Cloudflare challenge on the source endpoint (`primesrc.me`, tick box or spinner) | Camoufox's own humanizer: `humanize=True` is forced in API mode, and the sidecar emits no NopeCHA addon at all |
| hCaptcha, reCAPTCHA, Turnstile widgets on a video host page | the NopeCHA addon, as before, and only with `NOPECHA_KEY` set |

When the Cloudflare case is handled, the browser reports the addon as skipped and the row repeats it:

```
nopecha: not used here (the cloudflare challenge here is handled by the browser's humanizer)
```

The run log says it too: `camoufox humanizer: on (the source cloudflare challenge is passed by it)` and
`nopecha: not used on the source endpoint (the humanizer passes the cloudflare challenge)`.

### The behaviour, in the Python sidecar

Nothing here is a fixed step list. Every distance and every pause is drawn from a range, and a pause never repeats the
last one (`vary()` re-rolls until it differs):

1. The pointer sits at a random spot in the viewport, then moves in short impatient hops — small uneven steps, small
   jitter, pauses from 0.03 s to a quarter of a second, occasionally a small wheel nudge.
2. On the tick box: the pointer moves to the measured point (a few pixels of jitter around it), and the click happens
   **on that point** — no movement between aim and click, so the click cannot slide off the box.
3. A round presses the box **twice**, with a human gap (0.28–0.9 s) and often a short move away and back between the two
   clicks: an impatient person, not a double click.
4. After the round the pointer moves about while the page is watched for 2 s. If the page cleared, the round ends.
5. If it did not: a random wait of 0.8–2 s, then another round, up to 3 rounds. The whole thing is capped by the click
   budget the row already had (`WEB_DL_SOURCE_CHALLENGE_MS`, 25 s): it never spins forever.
6. At the end of the cap the row is handed to the owner's click card, exactly as before. A saved click still comes first.

The cheap watch between clicks reads the title, the tick box and the challenge stage, not the whole page text: reading the
text cost several seconds per check on this box, and those seconds are the click budget. That fix is what lets a second
round happen inside the 25 s cap at all.

### The rows, measured on the fixture host

`/api/l?key=gate2` clears on the first click, `/api/l?key=round2` ignores the first two clicks and clears on the third — so
it needs the second round. Both run headed under Xvfb, `WEB_DL_LIVE=1`:

```
tick box row (one round):
  challenge: a tick box is on the page — the browser's humanizer clicked it, cleared after 3.0 s ·
  nopecha: not used here (the cloudflare challenge here is handled by the browser's humanizer)

two-round row:
  challenge: a tick box is on the page — the browser's humanizer clicked it 3 time(s) in 2 round(s), cleared after 54.3 s ·
  nopecha: not used here (the cloudflare challenge here is handled by the browser's humanizer)

spinner row (nothing to click, unchanged):
  challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 8.2 s ·
  nopecha: not used here (the cloudflare challenge here is handled by the browser's humanizer)
```

The run log of the two-round row, in order:

```
challenge page: a tick box is on the page
challenge round 1/3: the browser's humanizer clicked the tick box 2 time(s)
challenge round 2/3: the browser's humanizer clicked the tick box 1 time(s)
challenge cleared after round 2 (3 click(s))
```

### The pointer is in the frames

The red ring is unchanged: it is a DOM element that follows every `mousemove` and flashes on `mousedown`, and each frame is
the browser's own screenshot, so the ring is painted into the picture. `scripts/camoufox/test_frames.py` now proves it:
two frames taken at two pointer spots must differ, and the ring must not be at one spot twice or invisible.

```
FRAMES OK: a slow page gives JPEG bytes, a gone page gives a reason, the ring moves in the frames
```


## The tick box that arrives after the first look (2026-12-12)

The owner's words: *"yes after that the button shows and its not clicking, cf randomly does this"*. On his own VPS the
source page showed a spinner with no widget first, and mounted the Turnstile tick box some seconds later. The row never
clicked it, because the sidecar decided "no widget on this page" once and then only waited.

Now that decision is never final:

- For the whole wait, one short pass every second looks again for the box, on the page **and inside its child frames**, and
  the box is clicked the moment it appears. Each pass is one line in the run log:
  `challenge watch 12: no tick box yet (12 s)`.
- A Turnstile box usually sits inside a **cross-origin iframe**. A locator inside that frame reports the position relative
  to the page viewport, so the measured point is a page coordinate: the click lands where a person sees the box, not at
  0,0 of the frame. The frame scan only runs when the page really has child frames, so it costs nothing elsewhere.
- The click budget starts when the box appears. A box that arrives at 20 s still gets its click window, and the capture
  deadline still caps the whole call: no configured timeout changes.
- The wait between clicks reads the title, the box and the stage only. Reading the page text cost seconds per check on a
  slow box, and those seconds are the click budget.

| What the page does | What the row says |
| --- | --- |
| Spinner, no box yet (the whole wait) | `challenge: no tick box yet, the spinner page is still checking — watching` |
| Box appears after that, then it clears | `challenge: the tick box appeared on the spinner page — the browser's humanizer clicked it 1 time(s) in 1 round(s), cleared after 8.7 s` |
| Box on the page from the start | `challenge: a tick box is on the page — the browser's humanizer clicked it 1 time(s) in 1 round(s), cleared after 5.3 s` |
| Spinner that clears itself | `challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 8.1 s` |

Proven on the fixture host, with a real headed browser (`WEB_DL_LIVE=1`, `src/server/webdl/source-self-challenge.live.test.ts`):

```
/api/l?key=late1   spinner, then a box at 5 s inside a cross-origin frame on another host name
/api/l?key=later1  the same, but the box arrives at 12 s: after the browser's first look
/api/l?key=self1   a spinner only, no box ever, clears itself at 8 s
/api/l?key=gate2   a real box from the start
```

The measured rows of one run (the last part of each row is the fixture host page's own overlay):

```
late tick box row:    challenge: a tick box is on the page — the browser's humanizer clicked it 1 time(s) in
                      1 round(s), cleared after 5.3 s · nopecha: not used here (the cloudflare challenge here is
                      handled by the browser's humanizer)
late arrived row:     challenge: the tick box appeared on the spinner page — the browser's humanizer clicked it
                      1 time(s) in 1 round(s), cleared after 8.7 s · nopecha: not used here (…)
spinner row:          challenge: waiting for cloudflare to clear itself (no checkbox on the page) — cleared after 8.1 s · …
tick box row:         challenge: a tick box is on the page — the browser's humanizer clicked it, cleared after 3.4 s · …
all five rows:        Tests  5 passed (5)
```

## Calibrate a host at any time (2026-12-12)

The owner's words: *"let me click on the live page anytime and calibrate"*. Until now the click card only opened on a row
that was stuck on a challenge. Now the same live page can be opened on purpose:

- **Admin → Calibrations** has a card, *Open a live page*: pick the host, pick what the click is for (`get past the
  captcha`, `start the video`), press **Open page**. Rift opens that host's page in the browser and shows the frame; tap
  the spot, press **Save this click**, and the point is stored for that host exactly as before (host + page pattern +
  purpose, in the `Calibration` table). **Stop** closes the browser.
- **Admin → Downloads** has a **Calibrate** button on every host row. It opens that row's own page, whatever the row's
  status (done, failed, waiting).
- The page for a host is taken from the newest row of that host, else from the newest saved click of that host. When Rift
  knows no page for that host yet it says so in plain words and asks for one host download first.
- The list keeps its delete button, and each saved click now says what it is for in the same plain words.

One live page at a time, admin only, in memory only, frame never written to disk: the same rules as before.

## Downloader settings from the web (2026-12-12)

The owner had to recreate the container for every change. Nine settings now live in the database and are read per row:

| Setting | What it does |
| --- | --- |
| `WEB_DL_SOURCE_CHALLENGE_MS` | the click budget for a source page that shows a tick box |
| `WEB_DL_SOURCE_SELF_CHALLENGE_MS` | the wait for a source page that only shows a spinner |
| `WEB_DL_HANDOFF_SECONDS` | how long a stuck row waits for the owner's own click |
| `WEB_DL_BROWSER_CONCURRENCY` | how many rows may hold a browser at once |
| `WEB_DL_HEADLESS` | headless browser, or a headed one on Xvfb |
| `WEB_DL_SOURCE_TTL_MS` | how long the source server list stays cached (one week by default) |
| `WEB_DL_PROXY` | the proxy the browser goes through |
| `NOPECHA_KEY` | NopeCHA key for the other captchas |
| `NOPECHA_EXT_PATH` | where the NopeCHA addon sits |

Rules, as the owner asked them:

- **The database value wins over the environment value.** Order: database value, then environment value, then the
  built-in default. Every field on **Admin → Settings** shows a badge with the one in force: `database value`,
  `environment value` or `built-in default`.
- **Applied without a container recreate.** The value is read when the next row starts, not only at boot. A saved browser
  count applies at once; rows already waiting keep their place in line.
- **Secrets stay secret.** `NOPECHA_KEY` is shown as `••••` and never written to a log or a row; a proxy password is shown
  as `••••` inside the URL. A masked value means "unchanged" when the page is saved. The key reaches the browser only
  through the sidecar's own environment; the log says `nopecha: key set from the database` and nothing more.
- **The environment variables still work as defaults.** Nothing has to be saved: an empty field means "use the env value,
  else the default", exactly as before. `docker-compose.yml` can keep every value it has.

```
Admin → Settings → Video-host downloader (Cloudflare)
  Cloudflare click budget (ms)   [ 25000 ]        database value
  Spinner wait (ms)              [ 90000 ]        environment value
  Time to click by hand (s)      [ 120 ]          built-in default
  Browsers at once               [ 1 ]            database value
  Browser window                 [ Headless ]     environment value
  Source list cache (ms)         [ 604800000 ]    built-in default
  Proxy for the browser          [ ••••           ]  database value
  NopeCHA key                    [ ••••           ]  environment value
  NopeCHA addon folder           [ /opt/…          ]  built-in default
```

![The downloader settings on Admin → Settings: nine fields, and a badge saying which value is in force](images/webdl-admin-settings-card.png)

![The live page card on Admin → Calibrations: a host, what the click is for, and Open page](images/webdl-admin-calibrate-card.png)

Both screenshots come from a real `next build` + `next start` with a seeded admin, taken by `scripts/webdl-admin-shots.py`
(Camoufox's Firefox, real fonts). The settings shot proves the whole loop: the script saves `30000` in the click budget and
`1` browser from the page itself, reloads, and the badge reads `database value` for both.

## Small pulls: the base image (2026-12-12)

Every small patch used to pull about 3 GB, because the Camoufox browser sat in the same image layer as the code. The image
is split in two:

- `ghcr.io/nopethedev/rift-webdl-base:<version>` — python, Camoufox and its browser download, ffmpeg, Xvfb, the GTK stack,
  the NopeCHA addon. Built by `.github/workflows/webdl-base.yml` (manual dispatch, or a push that changes
  `docker/webdl/base.Dockerfile`), and changed only when a base file or the Camoufox version changes.
- `ghcr.io/nopethedev/rift-webdl` — `FROM` that base plus the code, the Prisma client and the built app. A normal commit
  changes only that thin top layer.

The webdl build now runs only when its own files change (`docker/webdl/**`, `src/server/webdl/**`, `scripts/camoufox/**`,
`scripts/fixtures/**`, `package.json`, `package-lock.json`) or on a manual dispatch, never on every commit.

See the real sizes yourself (the numbers the PR quotes come from exactly these commands):

```bash
# the whole image and the base it sits on
docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl:sha-<short>
docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl-base:3

# a measured pull of each, from the registry
time docker pull ghcr.io/nopethedev/rift-webdl:sha-<short>
time docker pull ghcr.io/nopethedev/rift-webdl-base:3

# the layers a patch adds above the base
docker history --no-trunc ghcr.io/nopethedev/rift-webdl:sha-<short> | head
```

Pull the base once on the VPS; after that a patch pulls only the top layers. If the base tag is missing, the webdl job
fails on purpose and says to run the base workflow first.

## Source provider: a title id instead of a pasted URL

The operator does not have to find a host page. `src/server/webdl/sources/` asks a source provider where the servers are
for a movie or an episode, and the adapter for the returned host page does the rest.

**The default route is the site's own JSON API, by id.** No page is rendered, no title is searched for, and no item page
is read: the API takes the TMDb or IMDb id, and the response carries the servers.

```
{action:"from-id", tmdbId | imdbId, type, season?, episode?, host?}
   │
   ▼  the list call, inside the cleared browser
GET   {WEB_DL_SOURCE_URL}/s?imdb=tt0110357&type=movie
GET   {WEB_DL_SOURCE_URL}/s?tmdb=32726&season=1&episode=1&type=tv
   │     → { "servers": [ { quality, name, key, file_size, file_name, audio_type, audio_language } ] }
   ▼  every server no adapter can open is dropped and named in the row (`skipped`)
   ▼  the link call, for the chosen row only
GET   {WEB_DL_SOURCE_URL}/l?key=_ot5l
   │     → { "link": "https://voe.sx/e/t3isw0ddjm9v", "host_id": 48, "host": "voe.sx" }
   ▼  the host page
resolveHostUrl(link)  → Voe through voe-dl, the other adapters as before
```

- Movie: `GET /s?imdb=tt0110357&type=movie` (an IMDb id wins when both are given) or `GET /s?tmdb=8587&type=movie`.
- TV: `GET /s?tmdb=32726&season=1&episode=1&type=tv`.
- Link: `GET /l?key=<key>` returns `{ link, host_id, host }`; `link` is the real host page (`https://voe.sx/e/…`). The
  site sends a bare array (`[{…}]`) today, and both shapes are read. `&token=` is sent exactly as the site sends it, and
  only when the list answer carried one.
- Base URL: `WEB_DL_SOURCE_URL`, default `https://primesrc.me/api/v1`. Nothing else is hardcoded.
- The list is cached for one week (`WEB_DL_SOURCE_TTL_MS`), keyed by the id, the type and the season/episode. Only a
  non-empty list is kept: a challenge, an empty answer and an error are asked again. A challenge page is never cached.
- Both calls go through the same cleared browser a video host uses (`sources/session.ts`): a `403`, a
  `cf-mitigated: challenge` header or `<title>Just a moment...</title>` runs the shared challenge handler (the measured
  tick box, the saved click, the owner's hand-off card, the pictures). EzSolver supplies the Turnstile token. A saved
  `cf_clearance` pair (Settings, or `WEB_DL_CLEARANCE`) is only **seeded into that browser**, never the route itself: a
  `401`/`403` answer deletes the pair and the browser runs once more without it.
- A server no adapter can open is dropped **before** any browser is spent on it: it appears in `skipped` in the answer and
  in one log line, and never in the list the operator picks from. When the api lists servers and not one of them is usable,
  the call stops with `source-no-adapter` and names them: `The source listed 3 server(s) and no adapter handles any of
  them: Foo, Bar, Baz.`
- An episode is asked by the TMDb show id with `season` and `episode`, for any season
  (`/s?tmdb=1399&type=tv&season=2&episode=3`). The list cache key carries the show, the season and the episode, so
  episode 2 gets its own list and the same episode never repeats the challenge.
- A challenge that really clears and then leaves an empty page is **not** reported as an unsolved challenge, and the
  solver is not blamed for it. The call fails with `cleared, page empty — the challenge passed and the endpoint gave no
  answer · <url> · HTTP 200 · text/html · (empty body)` (code `source-cleared-empty`), and the row does not add
  "open Calibrations". The verdict `solved` needs a real answer — JSON from the endpoint, or real content on the page —
  never one marker such as a filled `cf-turnstile-response` field, a fired callback or a vanished widget. The same
  sentence comes from the sidecar when the api mode ends on a cleared page.
- The row says which route ran: `via the primesrc api`, `via the page's source table`, or
  `via the page's source table (fallback)`.

The names map to adapters in `hosts/index.ts` (`Voe` → voe, `Filemoon` → vidhide, `Dood` → dood, `Mixdrop` → mixdrop,
`Streamtape` → streamtape, `Streamplay` → streamplay, `Luluvdoo` → luluvdo, and the rest of the list there).

### The page route: kept, off by default

The older route — open the item page the catalogue site renders, read its table, follow its own `/links/gos/<key>` link —
is still here, and no longer the default. Two switches select it:

| Variable | Default | What it does |
| --- | --- | --- |
| `WEB_DL_SOURCE_ROUTE` | `api` | `page` uses the item page for every lookup instead of the api, and follows the row's gos link instead of calling `/l`. |
| `WEB_DL_SOURCE_PAGE_FALLBACK` | off | `1` (or `on`, `true`, `yes`) runs the item page **only** when the api call could not be cleared. The api error is logged, then the page route runs; the row says `via the page's source table (fallback)`. |

```
   ▼  TMDb title and year (the site's search needs a name, not an id)
   ▼  the item page, rendered in the Camoufox browser
open  {WEB_DL_CATALOGUE_URL}/home, type the title in #search_term, Enter   → /filter?s=…&ds=…
open  the best result (title words + year), read table.movie_version
   │     host, host_id, link_version, quality, views, and the `/links/gos/<key>` the page writes on hover
   ▼  the page's own link for the chosen row (page route only)
open  {WEB_DL_CATALOGUE_URL}/links/gos/<key>
   │     its own Turnstile, solved by the shared challenge handler, then its own redirect
   ▼  the host page
```

- On the page route the id in a Primewire URL is Primewire's own, never TMDb's (their `671` is not TMDb's `671`). The
  item page is therefore found only through the site's own search box; a URL is never built from a TMDb id.
- On the page route the item page's title and year are checked against the TMDb title before any row is used. A remake with
  the same name, or an unrelated film, gives `source-title-mismatch` and **no rows**: `The source page is not the film that
  was asked for: the item page says "… (1955)" (the page's year is 1955 and the film's is 2003); it was not used for …`.
- On the page route a page that carries no source table at all falls back to the api, and the row says `via the primesrc
  api`.
- `WEB_DL_SOURCE_ROUTE=page` is the only case where a gos link is followed. The default api route never opens
  `{WEB_DL_CATALOGUE_URL}`: the link comes from `/l?key=…`.
- The API sits behind Cloudflare: a plain request gets `403`, `cf-mitigated: challenge` and `<title>Just a moment...</title>`.
  Every request therefore tries three strategies in order, and the first JSON answer wins:
  1. **same context** — the browser that passed the challenge loads the origin root and fetches the URL in that page
     (`credentials: "include"`, `mode: "same-origin"`, referrer set).
  2. **clearance + plain HTTP** — the browser's cookies (`cf_clearance`, `__cf_bm`, session) and user agent are used for a
     plain Node request with `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: cors`, `Sec-Fetch-Dest: empty`, `Referer`,
     `Origin`, `Accept: application/json`. One request, no browser: `fetchWithClearance` in `sources/http.ts`.
  3. **navigate** — the tab loads the URL itself and the rendered body is read, with the usual challenge retry.

- The catalogue page, the gos page and the API share **one** challenge path: the measured box, the press read-back, the
  escalations and the pictures are the same code on every page. The three API strategies share **one** challenge budget
  (`WEB_DL_SOURCE_CHALLENGE_MS`, default 25 s), not one each: the last
  strategy starts only while budget is left. When the page stays behind the challenge the call ends with
  `challenge: unsolved after N s: the source blocked the request: every strategy got a Cloudflare challenge instead of JSON
  (…)`, and the first such answer for a host stops every later row of that host in the same run: those rows say
  `not reached: the source could not pass the challenge (challenge: unsolved after 25.0 s), so this row was not tried`.
  If all three fail, the last body, the headers and the strategy log are written to
  `perf/webdl-<timestamp>/l-failure.{html,headers.txt}` and the error says one line: `source-challenge`. A challenge page is
  never parsed as JSON and never returned as an empty server list.
- The clearance is cached per origin for the process. Once strategy 2 worked, later requests on that origin skip the
  browser entirely (`cached-clearance`).
- A challenge page is never parsed as JSON and never returned as an empty server list, on either route.
- A name with no adapter is dropped from the api answer and named in `skipped`; the other servers stay usable.
- `host` picks one server and resolves it right away. Without `host`, the action only lists the servers so the UI can show
  the choices first.

The interface is `src/server/webdl/sources/types.ts`; PrimeSrc is `primesrc.ts`. Another source only has to implement
`lookup` and `link` and be added to `sources/index.ts`.

## Install (optional sidecar)

The sidecar needs Python 3.10+ and the `camoufox` package. It is a separate process; it is not part of the Node build.

```bash
python3 -m venv .camoufox
./.camoufox/bin/pip install "camoufox[geoip]"
./.camoufox/bin/python -m camoufox fetch     # downloads the patched Firefox build
export CAMOUFOX_PYTHON="$PWD/.camoufox/bin/python"
```

Camoufox needs the usual Firefox system libraries (GTK 3, NSS, ALSA, libxkbcommon). On a normal desktop Linux or macOS
they are already there. On a bare container install them first, for example
`apt-get install -y libgtk-3-0 libnss3 libasound2 libxkbcommon0 libdbus-glib-1-2`. Rift itself does not need them.

The normal Docker image in this repo does **not** include Python or Camoufox. Use the image in the next section, or run
the app on a host that has them. Rift itself builds and runs without any of this.

### Docker image with the browser (optional)

`docker/webdl/Dockerfile` is the normal Rift image plus Python, the GTK/ALSA/NSS libraries and a baked-in Camoufox
browser. Use it only when you want host downloads in Docker; the plain `Dockerfile` is smaller and needs none of it. The
rest of the app is the same.

```bash
docker build -f docker/webdl/Dockerfile -t rift-webdl .
docker run -d --name rift-webdl -p 3000:3000 -p 4100:4100 \
  --shm-size=1g --memory=3g \
  -v rift-data:/app/data -v rift-media:/media rift-webdl
```

`--shm-size=1g --memory=3g` is required for the browser, not a preference. See
[The box must fit the browser](#the-box-must-fit-the-browser-and-the-endpoint-is-the-page-2026-12-12).

The image sets `CAMOUFOX_PYTHON=/opt/camoufox/bin/python`, `CAMOUFOX_SCRIPT=/app/scripts/camoufox/capture.py`,
`WEB_DL_HEADLESS=true` and `XDG_CACHE_HOME=/opt/camoufox-cache`. The build runs `python -m camoufox fetch`, so the
browser is inside the image and nothing is downloaded on the first job.

Size: **not measured.** There is no Docker daemon in the environment where this file was written, so the image was never
built. From the parts, the browser build alone is about 2.4 GB on disk (measured here) and the GTK/Python packages about
300 MB, on top of about 1 GB for Node, FFmpeg and the app: expect **2.5–3.5 GB**. The `Dockerfile` in the repo root stays
at its usual size; this one is bigger only because of the browser.

The browser build is needed only by the sidecar. The app does not use it, and the normal `Dockerfile` does not include it.

### Pull the published image instead of building it

CI builds `docker/webdl/Dockerfile` on every push to main and pushes it to `ghcr.io/nopethedev/rift-webdl` with `:main`
and `:sha-<short>` tags (the `webdl` job in `.github/workflows/docker.yml`; amd64 only, skipped on pull requests, and
docs-only pushes are ignored by the trigger). Both packages are public. The video-host image has no `latest` tag by
design; only the app image has one. Pull it after CI has built the commit, and either run the whole app from it:

```bash
# Both tags of a commit, with the sha- prefix the registry uses. A bare short sha answers 404 and looks like a missing
# image, so use the script (or add sha- by hand).
scripts/check-image-tags.sh ba3f926
# rift      ghcr.io/nopethedev/rift:sha-ba3f926         200
# rift      ghcr.io/nopethedev/rift:latest             200
# rift-webdl ghcr.io/nopethedev/rift-webdl:sha-ba3f926  200
# rift-webdl ghcr.io/nopethedev/rift-webdl:main        200

A 404 here is usually the request, not the registry. The tag name needs the `sha-` prefix, and the video-host image is a
single OCI manifest, so the `Accept` header must include `application/vnd.oci.image.manifest.v1+json`; without it the
registry answers 404 `MANIFEST_UNKNOWN`. The script sends both.

docker pull ghcr.io/nopethedev/rift-webdl:main
docker run -d --name rift -p 3000:3000 -p 4100:4100 \
  --shm-size=1g --memory=3g \
  -v rift-data:/app/data -v rift-media:/media ghcr.io/nopethedev/rift-webdl:main
```

…or keep the app where it is and point the sidecar at the image, so only the browser runs in a container (useful when
the app host cannot install GTK). `scripts/camoufox/camoufox-docker.sh` is that shim:

```bash
CAMOUFOX_PYTHON="$PWD/scripts/camoufox/camoufox-docker.sh" \
CAMOUFOX_SCRIPT=/app/scripts/camoufox/capture.py \
docker pull ghcr.io/nopethedev/rift-webdl:main
```

The shim runs the image with `--network host` (needed so the browser can reach the host sites) and passes the arguments the
engine sends. On Docker Desktop there is no `--network host`; remove that line or run the whole app in the container.
Every capture starts one container, so a resolve costs a few seconds of `docker run` on top of the browser.

Check the install from Admin → Add media → From a video host; the card shows the engine version. From a shell:

```bash
python3 -c "import camoufox; print(camoufox.__version__)"
```

## Configuration

All settings are environment variables. No secrets are committed.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CAMOUFOX_PYTHON` | `python3` | Interpreter that has the `camoufox` package. |
| `CAMOUFOX_SCRIPT` | `scripts/camoufox/capture.py` | Path to the sidecar script. |
| `WEB_DL_ENGINE` | `on` | `off` disables host downloads even when Camoufox is installed. |
| `WEB_DL_SOURCE_URL` | `https://primesrc.me/api/v1` | Source API base. The default route's list call (`/s`) and link call (`/l`) are built from it. |
| `WEB_DL_SOURCE_ROUTE` | `api` | `page` uses the rendered item page instead of the api, for every `from-id` lookup, and follows the row's `/links/gos/<key>` link instead of calling `/l`. |
| `WEB_DL_SOURCE_PAGE_FALLBACK` | off | `1` (or `on`, `true`, `yes`) runs the item page only when the api call could not be cleared. The row says `via the page's source table (fallback)`. |
| `WEB_DL_CATALOGUE_URL` | `https://primewire.channel` | The site whose rendered item page is the page route and its fallback. The search box is found at `<this>/home`. Unused by the default api route. |
| `WEB_DL_CATALOGUE_MS` | `120000` | Budget for one catalogue read (page route only): the site's search, the item page, and the hover that fills every row's gos link. |
| `WEB_DL_SOURCE_TTL_MS` | `604800000` | How long a resolved server list is kept (7 days). A failure, a challenge page and an empty list are never kept. |
| `WEB_DL_SOURCE_CHALLENGE_MS` | `25000` | Click budget for one whole source link call (`/l`), all browser attempts and all three strategies together, clamped to 5–90 s. A page with a tick box is clicked only inside this budget. When the challenge does not clear, the call fails with `challenge: unsolved after N s` and the first such result stops every later row of that host in the run. |
| `WEB_DL_SOURCE_SELF_CHALLENGE_MS` | `90000` | Wait for a source page that only shows a spinner and has nothing to click, clamped to 5–90 s. The full clamp is the default: Cloudflare's own interstitial often takes 20–40 s. See [Two Cloudflare pages](#two-cloudflare-pages-a-tick-box-and-a-spinner-that-clears-itself-2026-12-12). |
| `WEB_DL_LINK_TTL_MS` | `300000` | How long a resolved host link is kept (5 minutes). |
| `WEB_DL_HEADLESS` | `true` | `false` opens a real browser window (1280x800) instead of the headless build. Needs an X display on Linux; without one the run stops with one sentence. |
| `WEB_DL_HUMANIZE` | `true` | Human-like mouse/scroll before the challenge click. |
| `WEB_DL_TIMEOUT_MS` | `90000` | Budget for one page: load, challenge, first media request. |
| `WEB_DL_MAX_JOBS` | `1` | Parallel host downloads. Each job uses one browser and one FFmpeg. |
| `WEB_DL_BROWSER_CONCURRENCY` | `1` | Rows that may hold a browser at the same time (1–4). The rest wait with `waiting for a free browser`. One browser per row, always closed at the end. A too-small box fails the row before the browser starts; see [The box must fit the browser](#the-box-must-fit-the-browser-and-the-endpoint-is-the-page-2026-12-12). |
| `WEB_DL_CHALLENGE_ATTEMPTS` | `3` | Fresh browser contexts per resolve when the challenge click does not take (1–4). |
| `WEB_DL_CONNECTIONS` | `8` | Ranged segments downloaded at the same time, clamped to 1–16. `1` uses one connection (no parallel path). |
| `WEB_DL_LOCALE` | `en-US` | Browser locale. |
| `WEB_DL_PROXY` | empty | Proxy for the browser, e.g. a residential IP when the host blocks datacenter ranges. |
| `WEB_DL_PROXY_<HOST>` | empty | Per-host proxy, wins over `WEB_DL_PROXY` (`WEB_DL_PROXY_VOE`, `WEB_DL_PROXY_STREAMTAPE`, `WEB_DL_PROXY_DOOD`, `WEB_DL_PROXY_MIXDROP`, `WEB_DL_PROXY_VIDHIDE`). |
| `WEB_DL_FIXTURE` | empty | Replay one saved capture JSON instead of a browser (tests, debugging). |
| `FFMPEG_PATH` | `ffmpeg` | FFmpeg binary used to copy the stream. |

### A headed browser (`WEB_DL_HEADLESS=false`)

Headless stays the default. `WEB_DL_HEADLESS=false` starts Camoufox as a real 1280x800 window, which is what a desktop
browser does. On Linux that window needs an X display. Use a desktop session, or a virtual one:

```bash
Xvfb :99 -screen 0 1280x800x24 &
export DISPLAY=:99
WEB_DL_HEADLESS=false npm run webdl:doctor
```

`Xvfb` comes from the `xvfb` package (`apt install xvfb`). If no `DISPLAY` (or `WAYLAND_DISPLAY`) is set, the run stops
before a browser starts and says: "A headed browser needs a display: set DISPLAY (a desktop session or Xvfb) or run with
WEB_DL_HEADLESS=true." Windows and macOS always have a desktop session, so the check does not apply there.

### Headed mode in the video-host image

The `-webdl` image includes Xvfb, so a headless VPS needs no desktop. Its entrypoint starts the display only when you ask
for a headed run:

```bash
docker run -d --name rift \
  -p 3000:3000 -p 4100:4100 \
  --shm-size=1g --memory=3g \
  -v rift-data:/data -v rift-media:/media \
  -e WEB_DL_HEADLESS=false \
  ghcr.io/nopethedev/rift-webdl:main
```

- `WEB_DL_HEADLESS` unset or `true` (the default): the container starts no Xvfb and behaves exactly as before.
- `WEB_DL_HEADLESS=false`: the entrypoint starts `Xvfb :99` (1280x800), waits for its socket, exports `DISPLAY` and
then starts the app. `docker logs` shows `headed mode: Xvfb on :99 (1280x800x24)`. Camoufox then opens a real window on
that display. Xvfb stops with the container (`tini -g` sends the stop signal to both).
- `XVFB_DISPLAY` (default `:99`) and `XVFB_SCREEN` (default `1280x800x24`) change the display when `:99` clashes.
- If Xvfb cannot start, the entrypoint says so in `docker logs`, does not set `DISPLAY`, and the admin test page shows
the usual sentence: "A headed browser needs a display: set DISPLAY (a desktop session or Xvfb) or run with
WEB_DL_HEADLESS=true." It never falls back to headless without saying so.

**A display does not beat the Cloudflare wall by itself.** This image runs on a datacenter IP. A headed window with a real
click can still be refused: in a test on this box the source's link page drew the "Verify you are human" box, but the
widget sat in a closed shadow root, no iframe appeared in the DOM, and a click on the box did nothing. That is the IP
being flagged, not a missing display. A residential proxy (`WEB_DL_PROXY`) or a solved `cf_clearance` cookie is still the
way past it.

## Check the setup: `npm run webdl:doctor`

One read-only command says what this machine can do:

```bash
DATABASE_URL=file:./data/rift.db MEDIA_DIR=./media npm run webdl:doctor
```

It prints the download folder (and whether it is writable) with the free space, the Camoufox python, the browser build
and its binary path, every addon manifest it finds, the env vars that matter (`WEB_DL_ENGINE`, `WEB_DL_SOURCE_URL`,
`WEB_DL_CONNECTIONS` with the used value, `WEB_DL_HEADLESS`, `WEB_DL_PROXY`/per-host proxies, `NOPECHA_KEY`,
`TMDB_API_KEY`; secrets are shown as `set`, never printed), one line per host adapter with what has actually been proven,
and then one verdict line: `verdict: READY` or `verdict: NOT READY (…)`. It exits 1 when something essential is missing
(engine off, no Camoufox python, no browser build, download folder missing or not writable, under 1 GB free, no adapters).
It starts no browser, makes no network request and changes nothing.

Real output from this box (no `NOPECHA_KEY`, no `TMDB_API_KEY`):

```
download folder: /workspace/…/data/media/downloads (from settings)
free space: 25.1 GB
download folder writable: yes
free space above 1 GB: yes
browser binary: /workspace/homes/…/camoufox-bin
camoufox python: /tmp/cfvenv/bin/python
addon: NopeCHA: CAPTCHA Solver 0.6.1 at /tmp/noptcha
env NOPECHA_KEY: not set
env TMDB_API_KEY: not set
env WEB_DL_CONNECTIONS: not set (used: 8)
adapter streamtape (Streamtape): supported, proven (live download to a library file)
adapter voe (Voe): supported, unresolved (DDoS-Guard + hCaptcha; never passed)
…
verdict: READY
```

## The adapter interface

An adapter is a pure object. It does no network I/O and starts no browser; tests can call it with saved data.

```ts
// src/server/webdl/types.ts
interface HostAdapter {
  id: string;                     // "voe"
  label: string;                  // "Voe"
  domains: string[];              // ["voe.sx", "voe.to", ...]
  matches(url: URL): boolean;     // does this adapter handle that host?
  pageUrl(url: URL): string;      // normalize /e/<id> → the page the player lives on
  settleMs?: number;              // wait a little longer after load for lazy players
  clickText?: string[];           // button labels to click first ("Continue", "Play")
  pick(ctx: PickContext): ResolvedStream | null;
}

interface PickContext {
  pageUrl: string;                // page we asked for
  finalUrl: string;               // after redirects
  html: string;                   // final page HTML
  title?: string;
  requests: CapturedRequest[];    // every request: url, headers, status, playlist body
  userAgent: string;
  cookies: string;                // "a=b; c=d" for the whole browser context
  challenge?: "none" | "solved" | "unsolved" | "unknown";
}

interface ResolvedStream {
  host: string;
  pageUrl: string;
  kind: "hls" | "mp4" | "mpd";
  url: string;                    // what the downloader opens
  masterUrl?: string;             // HLS master, when one was seen
  variants: Variant[];
  headers: Record<string, string>; // Referer / Origin / Cookie / User-Agent
  durationSec?: number;
  live?: boolean;
  notes: string[];                // shown in the admin UI and the CLI
}
```

Helpers in `src/server/webdl/media.ts`: `classifyUrl`, `classifyByContentType`, `mediaRequests`, `replayHeaders`,
`parseMasterPlaylist`, `playlistDuration`, `isLivePlaylist`, `fetchPlaylist`. Use them instead of new code.

## Add a host

1. Make `src/server/webdl/hosts/<name>.ts`. Export one `HostAdapter`.
   - If the host rotates domains, add `resolvePageUrl` (probe the mirrors with `probeDomains` from `domains.ts`, short
     timeout, first answer wins) and `domainChoices` (for `--dry`). DoodStream is the example.
   - `matches` and `pageUrl` handle the domains and the watch-URL shape.
   - `pick` looks in `ctx.requests` first (newest successful media request wins), then in `ctx.html` (many hosts put the
     file URL in a script tag). Build the headers with `replayHeaders(request, ctx)` so `Referer`, `Origin` and
     `User-Agent` match the page, and add `Cookie` from `ctx.cookies`.
   - If the page needs a click before the player starts, list the labels in `clickText`.
   - Push one short `notes` line for each decision; the admin shows them.
2. Add it to `adapters` in `src/server/webdl/hosts/index.ts`. Order is the order of value.
3. Add a fixture in `src/server/webdl/fixtures/index.ts` and a case in `src/server/webdl/hosts.test.ts`.
4. Run `npx vitest run src/server/webdl` and `npx tsx scripts/webdl-resolve.ts <real page> --probe`.

## The hosts

| Host | Adapter | Page loaded | Video link out | First bytes | State on this machine (2026-12-12) |
| --- | --- | --- | --- | --- | --- |
| Streamtape | `streamtape` | yes | yes (mp4) | `HTTP 206 video/mp4`, 65,536 byte(s), `bytes 0-65535/1526089411`, first 8 bytes `00 00 00 20 66 74 79 70` | **live**: the whole chain, against the real page |
| Mixdrop | `mixdrop` | yes (redirected to `mxdrop.click`, "File not found") | no | none | **partially live**: the browser reached the page, but the turnstile there stayed up (unsolved after 78.4 s) and the sample link is dead |
| Vidhide | `vidhide` | yes (`vidhide.com`, "404 Not Found") | no | none | **partially live**: page loaded with no challenge; the sample link is dead, so no player ran |
| Dood | `dood` | no (`dood.to` did not answer: navigation timeout after 60 s) | no | none | **never run live**: the host did not answer this machine, and the old sample code is dead |
| Luluvdoo / Lplaygo | `luluvdo` | `/e/<id>` on `luluvdoo.com` and `lplaygo.com`, one adapter | yes (m3u8 or mp4 from the player request or the markup) | — | **built 2026-12-12**: reached by the owner's source answer; not run live from this machine |
| Voe | `voe` | yes (`voe.sx`, "404 - Not found") | no | none | **partially live**: page loaded with no challenge; the sample link is dead, so no player ran |

The known good sample is the one Streamtape served: **1,526,089,411 byte** MP4, first bytes
`00 00 00 20 66 74 79 70 69 73 6f 6d` (`ftyp` + `isom`). Only Streamtape matched it on this run.

Two more facts from the same run, and they are the honest limit of this machine:

- The **source lookup** works live: `https://primesrc.me/api/v1/s?imdb=tt0241527&type=movie` returned 21 servers
  (Streamtape ×3, Dood ×3, Filemoon ×4, Voe, PrimeVid ×2, Luluvdoo ×2, Vidmoly ×2, Vinovo ×2, Vidara, Streamplay).
- The **source link call** (`/l?key=…`) is blocked from this datacenter IP: the page shows a Cloudflare turnstile that
  never draws its checkbox in a headless browser. The run says so in one sentence:
  `challenge: unsolved after 123.4 s`. That is why the host pages above were opened by URL, not through the source.

Run the same sweep yourself (it needs the sidecar and a real network):

```bash
WEB_DL_LIVE=1 CAMOUFOX_PYTHON=/tmp/cfvenv/bin/python npx vitest run src/server/webdl/hosts/live.test.ts
```

Without `WEB_DL_LIVE=1` every test in that file is **skipped**, so `npm test` stays green on CI. A host that is blocked,
unreachable or out of sample links is reported as skipped with its reason; the file writes what it saw to
`perf/webdl-live/hosts.json` (gitignored) and never claims a host works that it did not see work.

**Voe** (`voe.sx`, `.to`, `.cx`, `.lol`, `.si`). The player page carries an obfuscated `source` value. The adapter runs
the same chain as the yt-dlp plugin: ROT13 → remove the junk pairs `@$ ^^ ~@ %? *~ !! #&` → Base64 → shift every code
point by −3 → reverse the string → Base64 → JSON with `source` / `direct_access_url`. The result is an HLS master.

### Voe first: the vendored `voe-dl` (2026-12-13)

Voe changes its player and breaks frozen copies of its decoder, so the image does not carry a copy of that code. It
installs [p4ul17/voe-dl](https://github.com/p4ul17/voe-dl) from `main` at **build time**, and every Voe resolve asks it
first, before the browser and before the page decoder above.

- **Command.** `/opt/camoufox/bin/python -m voe_dl -u <page>`. The tool's own code prints only the resolved link when its
  stdout is a pipe, and Node always pipes it, so this is a resolver: no file is downloaded.
- **Pin.** CI reads the newest `main` commit sha once and passes it as `--build-arg VOE_DL_COMMIT=<sha>`. The build fetches
  `https://codeload.github.com/p4ul17/voe-dl/tar.gz/<sha>`, installs it into `/opt/camoufox`, and writes the same sha to
  `/opt/voe-dl/COMMIT`. The image label `org.rift.voe-dl.commit` names it, and the first log line of the downloader says
  `[webdl] voe-dl <sha>`. A build with no arg resolves the current `main` itself, so the code and the COMMIT file always
  agree.
- **Failure is loud.** With no network, with the repository moved, or with a failed install, the build stops with an
  `ERROR: could not … voe-dl …` line. An old copy is never shipped quietly: the newer copy may already fix the Voe link
  that failed.
- **Fallback.** A missing install, a timeout (25 s), a non-zero exit or output with no link is only a note on the row
  (`voe-dl 1f2e3d4 exited 1: …`, `voe-dl 1f2e3d4 printed no video link`). The page decoder above then runs exactly as
  before, and the row keeps the note, so a Voe link from the decoder still says what was tried first.
- **To update it**, rebuild the image. Nothing is pinned in this repository; the pinned sha is a build input and a label.
  Ask the built image directly:

  ```bash
  docker image inspect --format '{{index .Config.Labels "org.rift.voe-dl.commit"}}' ghcr.io/nopethedev/rift-webdl:<sha>
  docker run --rm ghcr.io/nopethedev/rift-webdl:<sha> /opt/camoufox/bin/python -m voe_dl -h | head -3
  ```

**Streamtape** (`streamtape.com`, `.net`, `.to`, `.xyz`, `.site`). `/e/<id>` is rewritten to `/v/<id>`. The page builds
the file link at runtime from string parts, e.g. `('//cloud…&token=…').substring(3)`. The adapter has a small evaluator
for that expression: string literals, `+`, `.substring` and `.slice`. It never uses `eval`. Then it prefers the MP4 the
player actually requested, because that URL is already proven to work.

**DoodStream** (`dood.to`, `dood.wf`, `dood.watch`, `dood.so`, `doods.pro`, `d0000d.com`, `ds2play.com` and the other
mirrors). Both `/e/<code>` and `/d/<code>` are accepted; `/d/` is opened as `/e/`. DoodStream retires domains (301 to a
parking page, then 403), so the adapter has a **domain step**: before the browser starts it asks each known domain for
`/e/<code>` with a 3.5 s timeout, follows redirects, keeps the first that answers, and remembers it for the next resolve
in the same process. A 404/410 ends the search (the domain works, the file is gone). The adapter then reads the
`pass_md5` handshake and builds `<host>/<token>?token=<pass>&expiry=…`; the CDN URL has no file extension, so it is
classified by the response `content-type` of the request the player made.

**Mixdrop** (`mixdrop.co`, `.to`, `.ag`, `.bz`, `.ch`, `.club`, `.si`, `.sx`, `.vc`, `.watch` and a few more). The page
writes a `MDCore` object with `wurl` (MP4, often protocol-relative) and `vurl`/`hls` (manifest). No handshake and no token:
the CDN checks the Referer and the session cookie. When the page has no readable config, the captured manifest or MP4 is
used.

**Vidhide / Filemoon** (`vidhide.com`, `vidhidevip.com`, `filemoon.sx`, `filemoon.to` and the rest). The player config
carries `sources: [{file: …}]` or a `links` object with `hls4`/`hls3`/`mp4`. Some pages are packed with
`eval(function(p,a,c,k,e,d)…)`: those rely on the request the player makes, which the capture keeps.

## How to prove a host live

Run these in order. The first one needs no browser and no network, so it works on any box.

```bash
# 1. Which adapter matches, which domains it would probe, which page it would open
npx tsx scripts/webdl-resolve.ts https://dood.to/d/CODE --dry

# 2. Real run: open the page in Camoufox, find the stream, ask for the first bytes
npx tsx scripts/webdl-resolve.ts https://streamtape.com/e/CODE --probe

# 3. Offline check of the same pipeline from a saved capture (no browser)
WEB_DL_FIXTURE=data/host-capture.json npx tsx scripts/webdl-resolve.ts https://streamtape.com/e/CODE

# 4. The last mile: resolve, download the file, verify the size, probe it, import it
PATH=/tmp/ff:$PATH npx tsx --conditions=react-server scripts/webdl-download.ts https://streamtape.com/e/CODE --max-mb 40

# 5. The same, without a browser: reuse the saved stream URL + headers
npx tsx --conditions=react-server scripts/webdl-download.ts --cache data/stream.json
```

Step 2 prints the host, the final page, the kind, the stream URL, the header names, the notes, the challenge state, the
number of media requests, and then the probe line. A host counts as proven only when the probe shows `HTTP 200/206`, a
media content type, and a first byte pair like `0x47` (MPEG-TS) or `ftyp` (MP4). Anything else — DDoS-Guard, hCaptcha, a
403 on every domain, no media request — means **not proven**; copy the exact error into this file.

Step 4 needs `DATABASE_URL`, `DATA_DIR`, `MEDIA_DIR` and FFmpeg (`PATH=/tmp/ff:$PATH` on this box). It prints the resolved URL, one line per HTTP request (`GET <cdn> -> 206 (bytes=…), wrote N byte(s)`), the byte counts, the probe result, the final path, every job status change, and the library row it created. `--max-mb` stops the transfer at that size and deletes the partial file (a protection for small disks).

If the host blocks the cloud IP, set a residential proxy first. It is per host, so the others stay direct:

```bash
WEB_DL_PROXY_VOE=http://user:pass@host:port npx tsx scripts/webdl-resolve.ts https://voe.sx/e/CODE --probe
```

## The live browser frame on `/admin/test`

The live panel shows what the browser shows. A frame is a **JPEG the browser takes itself** (`page.screenshot`, not an X11
grab), so it works the same with `WEB_DL_HEADLESS=false` under Xvfb and with the headless build. Before each shot the
sidecar waits for the page to finish loading (`document.readyState === 'complete'`, capped at 3 s) and then about 400 ms
for the paint — a challenge page that keeps loading still gives a picture of what is on screen. The shot is about 1280 px
wide. A failed shot is retried once, then the step says `frame capture failed: <reason>`: never a silent blank.

- **Every step that opens a browser leaves its own frame**: the source lookup (when the source browser runs), each
  pick-the-host row (the `l?key=` page and then the host page), and the host page itself.
- **A step with no browser says `no frame yet`** in plain text, with why: `no frame yet — this step opened no browser.` or
  `no frame yet — the browser is starting.` The panel says `no frame yet` the same way when it has no picture.
- **Click a step's thumbnail** to look at that step again; the panel goes back to the live browser when the next step
  starts.
- **The click still lands on the right pixel**: the page sends the point as a fraction of the picture, so a frame shown at
  531 px and the same frame at 1280 px give one number, and the browser applies it to its own viewport.

Checked in a real browser on 2026-12-12 (1440×900, SQLite, Xvfb off, headless Camoufox here): the source step had its own
frame (48 732 bytes, `https://primesrc.me/`), the pick-the-host row had one (84 214 bytes), and a run with a host page given
by hand had the Streamtape page in the panel (39 890 bytes, `https://streamtape.com/e/abZBM`). The source link call itself
stays behind Cloudflare from this machine, so the host page came from the hand-typed URL, not from the source.

![The source step's own frame, looked back at from its thumbnail](images/admin-test-source-frame.png)

![A host page in the live panel while the row runs](images/admin-test-host-frame.png)

![A row's browser during pick-the-host](images/admin-test-live-frame.png)

### One button on `/admin/test`: "Run self check"

The owner runs rift in a container on a VPS and works from a phone. He cannot open a terminal to run the live file above.
So `/admin/test` has a **Run self check** button. It starts the repo's fixture host on a free port inside the container,
runs the five checks in the container's own browser, and shows one line per check with its browser path, a pass or fail,
the duration and the plain reason.

- It shows the environment first: `WEB_DL_HEADLESS`, the display, the Camoufox version, the ffmpeg version, the commit
  and the image tag when it can read them. That is what to paste into a bug report.
- It always proves **both browser paths**: the five checks run on the path the container uses, and a sixth line proves the
  other path. A headed path with no display is a visible **fail** with the reason, never a skip.
- Each line appears when it finishes. There is no blocking request: the page polls, so the rest of the page works while
  the check runs. The whole run stops cleanly at 6 minutes.
- The local-address allowance exists only inside this check. A real job still refuses a local or private address.

Checked on this machine on 2026-12-12 with `WEB_DL_HEADLESS=false` and `Xvfb :99`, SQLite, 1440 px wide window. One press
took **223.5 s** and showed `6 of 6 passed`:

| check | path | time | what it said |
|---|---|---|---|
| Full job through the fixture host | headed (Xvfb) | 20.9 s | `row imported · 8388608 bytes · sha256 13f08f59e8cc… · 22 frame(s)` |
| Seek: ranged bytes at the offset | headed (Xvfb) | 0.2 s | `206 bytes 5033164-5033173/8388608 · 5 ranged request(s) · sha256 ok` |
| Page that never clears | headed (Xvfb) | 37.3 s | `challenge: unsolved after 32.3 s · budget 30 s · no media request` |
| Saved click: saved, then applied | headed (Xvfb) | 132.1 s | `saved for 127.0.0.1 · used saved calibration for 127.0.0.1 · uses 1` |
| A frame for the step | headed (Xvfb) | 13.1 s | `13 frame(s) · newest 21900 bytes · no frame capture error` |
| Headless browser path | headless | 18.9 s | `headless browser gave 20 frame(s) · newest 33520 bytes` |

The environment block said `WEB_DL_HEADLESS=false`, `display :99`, `browser camoufox 0.5.9`, `ffmpeg 7.0.2-static`,
`commit 6705c43`.

![The self check after one press: environment, six checks, all pass](images/admin-test-selfcheck.png)

The container image must ship `scripts/fixtures/host-server.mjs`. If that file is missing, every check fails with
`the fixture host file is missing from this build (<path>)` instead of a blank screen.

## When a host fails: click it yourself (manual calibration)

Some pages cannot be passed automatically: an image captcha, a player that needs a real click, a consent box. The owner can
fix such a host himself, without a new release.

1. Run the test on `/admin/test`. A row that failed **offers `calibrate`** when a click could help.
2. `calibrate` opens **the same host page in the same browser**, paused, and shows the frame in the panel.
3. Click the frame: the captcha tick box for `challenge`, or the element that makes the player ask for the video for
   `extract`. The page sends the point as a fraction of the frame (plus the frame size and the URL).
4. The server clicks that point in the live Camoufox session and the run continues from there.
5. When the click worked (the challenge cleared, or a video request appeared), the point is saved for that host:
   **host, domain, URL pattern** (for example `voe.sx/e/*`), **point, purpose, when it was saved, how many times it has
   been used**. The table at the bottom of `/admin/test` shows them, with `delete` on each row.

Rules, and they are enforced in code and in tests:

- A saved click is used **only after** the automatic attempt failed. It never overrides a success.
- It is used **only for its own host** and its own URL pattern: another host, another path or another purpose never gets it.
- It is used **only while it exists**: a delete removes it at once, and nothing is cached on the side.
- The use counter goes up **only when a live browser really applied the click**, not when the row is merely looked up.

The test page names it when it happens: the row says `used saved calibration for voe.sx`.

Looked at in a real browser on 2026-12-12 (1440×900, SQLite): the `calibrate` action sits on the failed row and nowhere
else (0 buttons on the idle page and after a run whose rows failed before a host page was known), the frame fills the
panel, and a click at 10 % / 20 % of it arrived as `0.098 x, 0.199 y of 531x266` in the server log. The saved list showed
`voe.sx/e/* · voe · challenge · (0.310, 0.420) of 1280×720 · 2 uses`, and `delete` emptied it and left
`No saved clicks yet`. A run through the blocked source link ended in 34.2 s (3 rows failed, 18 not reached, one reason)
instead of the 123.4 s one link took before the budget existed.

![The test page, idle](images/admin-test-idle.png)

![A run where the source challenge did not clear: 3 rows failed, 18 not reached, one reason](images/admin-test-run.png)

![The calibration surface: the whole frame, waiting for your click](images/admin-test-calibrate.png)

![After the click: the run continues](images/admin-test-calibrated.png)

![The saved-calibrations table with delete](images/admin-test-calibrations.png)

## The source page is a calibration target, and the ring follows the pointer (2026-12-13)

### Calibrate the source page

The source endpoint (`primesrc.me/api/v1/l?key=…`) now shows a Cloudflare Turnstile, and the browser's humanizer does not
clear it. It fails **before any host row exists**, so there was nothing on the calibrate screen to open: the only targets
were video host endpoints.

It is a target of its own now. On `/admin/test`, in the *Saved calibrations* card, one box takes the full `/l` link or just
the source domain (an empty box uses the key Rift saw last), and **Calibrate source** opens that page in the live Camoufox
session with purpose `challenge`. The frame appears, the owner taps the Turnstile box, and *Send this click* puts the point
into the real browser. The same card on `/admin/calibrations` offers *Source page (the /l endpoint)* in its host list.

Rules, enforced in code and in tests:

- The point is saved under host `source`, with the page's own pattern (`primesrc.me/api/*`). A host row looks under its
  domain name, so it can never pick a source point up, and the source step can never pick up a host point.
- The pattern carries the domain: a point made on one source mirror is never used on another.
- On a real run it goes down **only after** the automatic attempt failed — after the first full click round on a tick box
  page, or after the spinner page's own wait. Never before, and never on a page that is already clear.
- It shows in the saved list with `source page`, next to its pattern, point and use count, and `delete` stops it at once.

The row says one of two things:

    used the saved source click: the page cleared
    used the saved source click, but the challenge is still showing: raise the Cloudflare click budget in settings

The second line is the one to act on: the click landed and the page did not clear inside the click budget, so the next try
needs more of it (*Cloudflare click budget (ms)* in Settings).

![The source calibrate box on /admin/test, under the saved-calibrations list](images/admin-test-source-calibrate.png)

### The red ring follows the pointer again

The circle that shows the browser's mouse sat in the middle of every frame. The cause was not the drawing and not the
size: the ring is drawn in the page in CSS pixels, which is right. The screenshot path called `place_pointer(page)` with no
argument on every frame, and that put the ring back at the stored fraction, which was the initial `0.5, 0.5` and was never
written by a move.

There was a second cause, and it also made a saved click miss a box the owner had hit by hand: the sidecar measured the
frame with `page.viewport_size`, which Camoufox leaves empty, and fell back to **1280×720**. The real window was 1288×631,
so a fraction of the frame was turned into the wrong pixel on every click and every ring.

The position now comes from the browser itself: the page keeps the point from its own `mousemove` / `pointermove` /
`mousedown` events and reports it with `window.__riftPointerGet()`. Every frame asks for that point and redraws the ring
there, so it follows each move, click and wheel scroll of the humanizer. A point a caller settles explicitly (a saved click)
still wins, and after a navigation the last reported position is used once, until the new page reports a move of its own.
Before the pointer has moved at all, nothing is drawn: a guessed spot is worse than no ring. The frame size comes from the
page's own `innerWidth`/`innerHeight` when `viewport_size` is empty, so the ring and a saved point use the size the page
really lays out in.

The reported point is proven to move in `live-frame.test.ts`: the sidecar's own script is run with a small DOM, two moves
at (100, 120) and (640, 300) are sent, and the reported point and the ring's `left`/`top` must change with them.

### Proven on the fixture host

The fixture has a source page whose box the automatic path can never find (no checkbox role, no frame, no text it measures).
In a real Camoufox session the sidecar watched it for 8 s, clicked the saved source point, the page cleared, and the link
JSON came back in 24.7 s (`uses the saved source click only after its own attempt, and the source then answers`). The
sidecar log said `a saved calibration was applied (challenge), the page cleared`, then `challenge: click in 11.7 s (the
saved source click cleared it after the automatic attempt)`. A second case saves the same point and calls the ordinary
source page, which clears itself: the click is not used at all (`calibrationUsed` is empty).", "allowMultiple

## A page that never says "loaded"

A challenge page keeps a request open, so the `load` event never fires. Waiting for it used to spend the whole 45 s
budget: 10 of 12 rows in the owner's real run died with `Camoufox exited with code null`. The sidecar now waits on
`DOMContentLoaded` and then on a positive content signal (a `video`, a direct file link, or a challenge widget), inside
the attempt budget. When nothing appears, the reason is `page had no player and no challenge`.

Every failure names the stage it died in and the page: `stage nav (<url>): …`, `stage challenge (<url>): …`,
`stage extraction (<url>): …`. The row never carries only an exit code.

## The source answer: a bare array

`https://primesrc.me/api/v1/l?key=…` answers with a bare array:

```json
[{"link":"https://lplaygo.com/e/o786oxjyk46z","host":"luluvdoo.com","host_id":68}]
```

Rift reads that array, the older `{link, host, host_id}` object and `{servers:[…]}`. The content type is ignored: the body
decides. When the body is not JSON, the reason says what came back: `the source answered text/html, not JSON: <!doctype html…`
with the content type and the first 200 characters.

An unknown host says `no adapter for <host>`.

## Pause a job and click it by hand

When a real job's page needs a person, the row does not fail: it goes to `waiting`, shows the live frame, the host, the
page URL and the time left, and the page stays open in the same browser. The time is `WEB_DL_HANDOFF_SECONDS` (default
120 s, kept between 30 and 600 s).

![The waiting row: live frame, host, page and time left, one button](images/admin-downloads-handoff-waiting.png)

The owner taps the frame where the page needs a click, then taps **Send this click**. That click goes into the live page.
When the page opens, the same job goes on from that page and the row says `cleared by hand after N s`:

![Cleared by hand: the same row finishes with the real file](images/admin-downloads-handoff-cleared.png)

The click is saved for that host and the page's first path segment. The next job on the same host puts it down before any
automatic attempt: it never enters `waiting`, and the row says `used saved calibration for <host>`.

![The next job: the saved click is used, no waiting](images/admin-downloads-handoff-second-job.png)

The two rows above are from one run: the first was cleared by hand after 2 s, the second used that saved click with no
waiting, and both finished at 8 388 608 bytes with sha256 `13f08f59e8cc…`.

Nobody clicks in the time left: the row fails with `challenge: unsolved after N s — no click came`, the queue carries on
and the browser closes. The waiting state lives on the server, so a page reload shows the same row and a fresh frame.

## NopeCHA in the browser profile

The addon loads from `NOPECHA_EXT_PATH` (default `/opt/camoufox-addons/noptcha`) only when `NOPECHA_KEY` is set and the
folder holds a `manifest.json`. It is never required. The capture sends `nopecha: loaded from <path>` or
`nopecha: not loaded (<reason>)`, and the self check on `/admin/test` shows the same line in its environment block.

## End to end

The last mile is `src/server/webdl/transfer.ts`: HTTP GETs with the captured `Referer`, `Origin`, `User-Agent`, `Accept`
and `Cookie` headers, written to `<downloadDir>/temp/`, compared with `Content-Length`, probed with ffprobe on the first
1 MiB, then renamed into `<downloadDir>/<title>/<title>.mkv` and imported. The job row carries `downloaded`, `size` and
`progress` from the real byte count, so the admin UI shows real progress.

The download runs over **ranged segments**: one `Range: bytes=0-0` request learns the real total from `Content-Range`, then
`WEB_DL_CONNECTIONS` (default 8, clamped 1–16) segments run at the same time into `temp.part.<n>` files. A segment that
drops resumes from its own offset with `Range: bytes=<have>-`; the segments are merged in index order; the merged size
must equal the total. A server that answers `200` to a ranged request falls back to one connection (never an appended
duplicate), one failing segment stops the others and deletes every temp file, and `WEB_DL_CONNECTIONS=1` keeps the simple
one-stream path. Pause and cancel delete the partial file and all its segments.

**Live run, 2026-12-11, `https://streamtape.com/e/LQYwpG81BwiRGOv`, free disk 26 GB of 32 GB.**

```
host:      streamtape
page:      https://streamtape.com/v/LQYwpG81BwiRGOv
kind:      mp4
stream:    https://861134107.tapecontent.net/radosgw/LQYwpG81BwiRGOv/<signature>/<name>.mkv.mp4?stream=1
headers:   {"Referer":…,"Origin":…,"User-Agent":…,"Accept":…,"Cookie":"8 cookie pair(s)"}
challenge: none  requests seen: 1  took: 23.3s
```

Probe of the same URL with a 1 MiB range (a real request, headers replayed):

```
GET 206 video/mp4 range: bytes 0-1048575/1526089411 len: 1048576
first hex 000000206674797069736f6d   (MP4 ftyp, brand isom)
ffprobe on that 1 MiB: "reached eof, corrupted STTS atom" → the transfer falls back to probing the complete file
```

Capped run (`--max-mb 40`):

```
status:    downloading 0/0 B (0.0%)
status:    downloading 41108984/1526089411 B (2.7%)
error:     The file is larger than the 40 MB cap for this run.
result:    status=error downloaded=0 size=1526089411
file:      …/downloads/host-streamtape/host-streamtape.mkv (missing)
library:   no MediaFile row for that path
```

The temp directory was empty afterwards and no library row was written: the cap path deletes its partial file.

### Small file: the whole last mile, proven

A plain HTTPS file (not a host adapter: no Camoufox, no adapter) went through the same transfer → probe → move → import
path, with 8 connections:

```
cache:     data/small-http.json (resolution skipped)
job:       cmxj4jlb40000lmtkxjhtzqot "Big Buck Bunny 10s HTTP test"
[webdl] GET …/Big_Buck_Bunny_360_10s_1MB.mp4 -> 206 (bytes=0-0), wrote 0 byte(s)
[webdl] GET … -> 206 (bytes=0-123877), wrote 123878 byte(s)      … eight segments, 123,878 bytes each
[webdl] Big Buck Bunny 10s HTTP test: 991017 byte(s) of 991017, 9 request(s) on 8 connection(s), probe head/mov,mp4,m4a,3gp,3g2,mj2/h264
status:    imported 991017/991017 B (100.0%)
result:    status=imported downloaded=991017 size=991017
file:      …/downloads/Big Buck Bunny 10s HTTP test/Big Buck Bunny 10s HTTP test.mkv (991017 byte(s))
library:   MediaFile cmxj4jlop0001lmtkpurj7dd4 status=unmatched (no title match)
```

So the size check (`991,017 = 991,017`), the ffprobe on the head (`h264` in an MP4 container), the move out of temp and the
library row are proven. The row is `unmatched` because this box has no TMDb API key: the importer writes the file and its
`MediaFile` row, and a title/year/type needs TMDb. With a key, the row is matched by the name or the id the wizard sends.

With one connection the same file reached 120,598,008 bytes in about twelve minutes and then moved at roughly 0.2 MB/s,
so it needed about two hours. **With `WEB_DL_CONNECTIONS=8` it finished:**

```
[webdl] GET … -> 206 (bytes=0-0), wrote 0 byte(s)                      ← the probe that reads the total
[webdl] GET … -> 206 (bytes=0-190761176), wrote 190761177 byte(s)      ← 8 segments of 190,761,177 bytes
[webdl] GET … -> 206 (bytes=190761177-381522353), wrote 190761177 byte(s)
… six more segments …
[webdl] streamtape LQYwpG81BwiRGOv: 1526089411 byte(s) of 1526089411, 9 request(s), probe full/mov,mp4,m4a,3gp,3g2,mj2/h264
status:    completed 1526089411/1526089411 B (100.0%)
result:    status=completed downloaded=1526089411 size=1526089411
file:      …/downloads/streamtape LQYwpG81BwiRGOv/streamtape LQYwpG81BwiRGOv.mkv (1526089411 byte(s))
```

- **Time:** job created 15:11:57.399, completed 15:18:59.782 → **422 s (7 min 2 s)** for 1,526,089,411 bytes = **3.6 MB/s**,
  about 18× the one-connection rate.
- **Size check:** 1,526,089,411 = 1,526,089,411 from `Content-Range` (exact), merged from 8 segment files.
- **Probe:** the 1 MiB head was not enough for this file (`STTS` needs more data), so the transfer probed the complete file:
  `mov,mp4,m4a,3gp,3g2,mj2` with `h264`. That is the fallback path working on a real file.
- **Import:** `importDownload` on that row took 0.3 s and created `MediaFile cmxj4ucqi…` (1,526,089,411 B, `h264`) with
  `status=unmatched` and the warning `TMDB is not configured; the file was imported as unmatched`. The file stays in the
  downloads folder; with a TMDb key the importer matches it and the wizard's title, year and type come from that.

### Durable resume across a restart

`<job>.state.json` sits beside the temp files: the real total, the segment count, the bytes each segment has, the final
path, the page URL and the captured headers with the cookie value replaced by `[redacted]` (a file on disk never carries a
session cookie). The segment files are the truth on restart, so a buffer lost in the crash cannot double-write.

On start, `boot.ts` calls `resumeHostDownloads()`, which scans `<downloadDir>/temp` for `running` states and continues
each segment from its own file size. The state file also holds the signed media URL the run used, and that URL is tried
first with the stored headers (cookie values are `[redacted]`, so a fresh cookie from the caller wins when there is one).
**No browser opens on a normal restart.**

Three cases, each with its own log line:

- **The stored link still works:** the probe asks `Range: bytes=0-0`. A `206` with the same total logs
  `stored link still valid (HTTP 206 on Range bytes=0-0), continuing the segments at their offsets`, and every segment asks
  `Range: bytes=<its offset>-<end>`.
- **The stored link expired** (the CDN answers `401/403/404/410`): `downloadFile` throws `expired-url`, keeps the
  segments and the state, and the runner resolves the page **once**
  (`the stored media link expired (…) - resolving <page> once more`). The new URL and the fresh cookies continue the same
  offsets. If the page cannot be resolved either, the row fails with that error.
- **A real restart:** the server total changed (`the server total changed (X -> Y): restarting from zero`) or a segment
  answers `200` to a nonzero offset (`the server answered 200 to Range bytes=N-: restarting from zero`). Nothing else
  restarts a file.

Every ranged segment checks the answer: a `Content-Range` that starts anywhere but the asked offset is an error
(`range-mismatch`), so bytes can never land in the wrong place. The log line per segment names its offset, the `Range` it
sent and the `Content-Range` it got.

A cancelled job leaves a `cancelled` state and is never picked up. Success deletes the segments and the state; a failure
deletes both too.

**Live crash and restart, 2026-12-11.** A download of the Streamtape file started at 15:27:20 with 8 connections. When it
reached about 13 % the process was killed with `SIGKILL`, on purpose. The state file held `total 1526089411`, `connections
8`, `segments [32437717, 26049997, 31456717, 3603917, 32249293, 20970956, 31690187, 31456715]` (sum `209915499`) and
`"Cookie": "[redacted]"`. A new process called `resumeHostDownloads()` and continued:

```
[webdl] resuming Begum of Crime (2026) (cmxj53e6j0000s9tkcon22oau) from 209915499 byte(s)
resume scan started 1 job(s): cmxj53e6j0000s9tkcon22oau
[webdl] GET … -> 206 (bytes=575952984-763044707), wrote 187091724 byte(s)
[webdl] GET … -> 206 (bytes=795752753-953805884), wrote 158053132 byte(s)
[webdl] Begum of Crime (2026): 1526089411 byte(s) of 1526089411, 9 request(s) on 8 connection(s), probe full/mov,mp4,m4a,3gp,3g2,mj2/h264
imported 1526089411/1526089411 (100.0%)
MF cmxj5do1d0000… unmatched 1526089411 mov,mp4,m4a,3gp,3g2,mj2/h264 | path=…/downloads/Begum of Crime (2026)/Begum of Crime (2026).mkv
```

Wall clock 15:27:20.971 → 15:35:20.495 = **479 s** for 1,526,089,411 bytes including the crash and the restart (≈3.2 MB/s
average). The first segment was already complete, so it made no request; the other seven started at their recorded offsets,
not at zero. The state file disappeared and the temp folder was empty afterwards.

### Live crash and restart with the stored URL, 2026-12-11

A fresh Streamtape download (`LQYwpG81BwiRGOv`, total `1526089411`) ran with `WEB_DL_MAX_JOBS=2` and 8 connections. At
`16:33:27`, at 363,114,091 bytes (23.8 %), the app process was killed with `SIGKILL`. The state file held:

```
total 1526089411 segments [48111061, 47134157, 46142925, 46136781, 44039629, 46273996, 37748171, 47527371]
```

A new process booted at 16:33:35 and logged, without any browser:

```
[webdl] resuming Resume proof streamtape (cmxj7ex1z000172tkaeinq4mb) from 363114091 byte(s)
[webdl] cmxj7ex1z000172tkaeinq4mb: stored link still valid (HTTP 206 on Range bytes=0-0), continuing the segments at their offsets
[webdl] segment 0: resuming at byte 48111061 from 48111061 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.0
[webdl] segment 1: resuming at byte 238872230 from 48111053 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.1
[webdl] segment 2: resuming at byte 429633407 from 48111053 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.2
[webdl] segment 3: resuming at byte 618420312 from 46136781 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.3
[webdl] segment 4: resuming at byte 807100721 from 44056013 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.4
[webdl] segment 5: resuming at byte 1001916937 from 48111052 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.5
[webdl] segment 6: resuming at byte 1182315233 from 37748171 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.6
[webdl] segment 7: resuming at byte 1383439290 from 48111051 byte(s) already in cmxj7ex1z000172tkaeinq4mb.part.part.7
[webdl] segment 0: has 48111061 byte(s), asked Range bytes=48111061-190761176, got HTTP 206 Content-Range bytes 48111061-190761176/1526089411 - continues at the offset
[webdl] segment 4: has 44056013 byte(s), asked Range bytes=807100721-953805884, got HTTP 206 Content-Range bytes 807100721-953805884/1526089411 - continues at the offset
[webdl] segment 1: has 48111053 byte(s), asked Range bytes=238872230-381522353, got HTTP 206 Content-Range bytes 238872230-381522353/1526089411 - continues at the offset
[webdl] segment 5: has 48111052 byte(s), asked Range bytes=1001916937-1144567061, got HTTP 206 Content-Range bytes 1001916937-1144567061/1526089411 - continues at the offset
[webdl] segment 2: has 48111053 byte(s), asked Range bytes=429633407-572283530, got HTTP 206 Content-Range bytes 429633407-572283530/1526089411 - continues at the offset
[webdl] segment 7: has 48111051 byte(s), asked Range bytes=1383439290-1526089410, got HTTP 206 Content-Range bytes 1383439290-1526089410/1526089411 - continues at the offset
[webdl] segment 3: has 46136781 byte(s), asked Range bytes=618420312-763044707, got HTTP 206 Content-Range bytes 618420312-763044707/1526089411 - continues at the offset
[webdl] segment 6: has 37748171 byte(s), asked Range bytes=1182315233-1335328238, got HTTP 206 Content-Range bytes 1182315233-1335328238/1526089411 - continues at the offset
[webdl] Resume proof streamtape: 1526089411 byte(s) of 1526089411, 9 request(s) on 8 connection(s), probe full/mov,mp4,m4a,3gp,3g2,mj2/h264
```

`Content-Range` starts at the asked offset for all eight segments, the merged file is `1,526,089,411` bytes (equal to the
server total), the row went `imported`, `/downloads` held no temp file, and the finished file on disk was
`1,526,089,411` bytes. The signature had not expired during those 8 s, so no re-resolve line appears in this run; the
`expired-url` path is covered by the unit test that asserts the segments and state survive a `410`.

### HLS through the same transfer

A VOD HLS stream no longer goes to one `ffmpeg -c copy` run. `hls.ts` fetches the playlist with the captured headers, follows
one master level to the media playlist, reads `#EXTINF` segments and checks for `#EXT-X-ENDLIST`. Then:

- every segment is fetched by the same `WEB_DL_CONNECTIONS` worker pool into `<job>.seg.<n>` beside `<job>.part`, each with
  its own `Range` resume from its own file size (a dropped segment continues at its offset, not at zero);
- the same `<job>.state.json` is written, with two extra fields: `kind: "hls"` and `signature: "<segment count>:<media
  sequence>"` (plus the per-segment byte list, so `segments.length` is the segment count). `total` stays `0` because an HLS
  playlist states no byte size; the startup scan accepts such a state when at least one segment has bytes;
- the segments are joined in playlist order (byte concat is correct for MPEG-TS) into `<job>.part`, then FFmpeg remuxes it
  `-c copy` into the manager's `.mkv`. If the remux fails, the joined MPEG-TS file is moved to the final path and the job
  logs `remux: failed, the joined MPEG-TS file was kept` — the download is not thrown away;
- a different segment count or `#EXT-X-MEDIA-SEQUENCE` means the playlist was rebuilt: the job restarts from zero with one
  line, `the playlist changed (2:0 -> 3:0): restarting from zero`;
- cancel and failure delete every `<job>.seg.*` file and the state file. `cleanHlsTemp()` does the same from the API's cancel;
- a live playlist (no `#EXT-X-ENDLIST`) still uses the FFmpeg copy, and the log says so: `live playlist, so FFmpeg copies it
  (no segments, no resume)`. There is no end to such a playlist, so there is nothing to list or resume.

Tests (`hls.test.ts`, a real local HTTP server, FFmpeg remux replaced by a copy): the master is followed, three segments are
fetched in order and joined; a saved state resumes one segment with `Range: bytes=300-`; a segment that drops at 700 bytes
continues with `Range: bytes=700-`; a changed signature restarts from zero; cancel leaves the folder empty and no state file;
a failed remux keeps the joined file; a live playlist raises `hls-live` before writing anything.

**Not proven live:** no Voe/Dood/Mixdrop HLS stream was available here (those adapters are unresolved), so this path has not
run against a real host playlist — only against the local server in the tests.

**One caveat about the job row.** The CLI stopped polling at `completed` and exited, which killed the import that runs
after it; I ran `importDownload` for that row separately (0.3 s, the row above). The CLI now waits for `imported` or
`error` instead of exiting at `completed`.

## Rift integration

- `GET /api/admin/downloads/host` returns the adapter list and the engine status.
- `POST /api/admin/downloads/host` with `{action:"from-id", tmdbId | imdbId, type, season?, episode?, host?}` asks the
  source for the servers of a title and, when `host` is given, resolves that one.
- `POST /api/admin/downloads/host` with `{action:"resolve", url}` captures and resolves. With
  `{action:"start", resolutionId | url, name, tmdbId, mediaType, season}` it starts the transfer (resumable HTTP for
  mp4/mpd, segments plus remux for HLS VOD, FFmpeg for a live HLS playlist). A resolved stream is cached per page URL for 15
  minutes, so a second start on the same page does not open a browser again.
- `PATCH /api/admin/downloads/[id]` and `DELETE` on the same URL handle `web:` rows in `webdl/manager.ts` (pause, resume,
  import, delete). Torrent rows go to the torrent manager as before.
- `Download` rows use `infoHash = "web:" + sha1(streamUrl)` (the column is unique and non-null) and
  `magnet = "webdl:<pageUrl>"`, so a paused job can be resolved again.
### Captcha solver (NopeCHA)

The source's `/l` step answers with a Cloudflare **managed** challenge. Cloudflare shows no turnstile there, so the sidecar
has nothing to click, and no amount of waiting helps. The owner asked for the **NopeCHA: CAPTCHA Solver** addon by name:
it is the addon on addons.mozilla.org with the slug `noptcha` (id `2760494`, Mozilla-signed, version 0.6.1). Its content
script runs inside `challenges.cloudflare.com/cdn-cgi/challenge-platform/*`, which is the frame a managed challenge uses.

- **Where it lives.** `docker/webdl/Dockerfile` downloads
  `https://addons.mozilla.org/firefox/downloads/file/4846234/noptcha-0.6.1.xpi`, unzips it to `/opt/camoufox-addons/noptcha`
  and stops the build with a clear error if the download or the `manifest.json` check fails. Camoufox takes extracted addon
  folders, not an `.xpi`. `uBlock Origin` stays in.
- **Loading it.** `scripts/camoufox/capture.py` reads `CAMOUFOX_ADDONS` (comma or colon separated folder list). Empty means
  `/opt/camoufox-addons/noptcha` when that folder exists; `CAMOUFOX_ADDONS=none` turns extensions off; a missing folder logs
  one line (`addon skipped: ... has no manifest.json`) and the browser starts without addons, as before.
- **A key is required.** The addon does nothing without a key of its own. The key is **never** in the image and never in git:
  set `NOPECHA_KEY` in the app's environment. Camoufox loads the addon, the run log shows `nopecha loaded: yes` with the
  internal uuid, and the key is handed over through the addon's own import page `https://nopecha.com/setup#<key>` (its content
  script writes it to the addon's storage). The run log then says `nopecha key set: yes`.
- **Why the import page and not its settings screen.** The addon's settings live in its toolbar popup, and this browser build
  cannot open `moz-extension://` pages at all: the navigation hangs and no web content may frame them (the addon declares no
  web-accessible resources). The sidecar tries the popup first, saves the failure as
  `perf/webdl-<time>-nopecha/nopecha-settings-error.txt`, and then uses the import page; that page is dumped as
  `nopecha-import.html` with the key replaced by `***`. The import page cannot read the value back from storage, so the log
  says so in words: *imported through nopecha.com/setup; not re-read from addon storage*.
- **Disabling it.** `CAMOUFOX_ADDONS=none`, or leave `NOPECHA_KEY` empty: the addon loads, solves nothing, and the run log
  says `nopecha key set: skipped`.

**Live result with the addon active, no key** (this machine has no `NOPECHA_KEY`): fresh `/s` for `tt0110357` gave key
`IJR_u`; the log shows `addons: /tmp/noptcha`, `nopecha loaded: yes (uuid 0b9345fa-...)`, `nopecha key set: skipped
(NOPECHA_KEY is not set)`; `/l?key=IJR_u` showed six challenge rounds with no turnstile frame, strategy 1 and strategy 3
both got **HTTP 403**, and no JSON parsed. The addon is in the browser and does not help without its key.

**Live result of the key path** (with a placeholder key, to test the mechanism only): the popup failed to open (10 s
timeout, saved), the import page loaded, listed the key and the log said `nopecha key set: yes`. A placeholder key cannot
solve anything: `/l` stayed **403** with no JSON. **A real key was not available here, so the solve itself is unproven.**

### The wizard

- The wizard (`src/app/admin/media/new/wizard.tsx`) has two host sources:
  - **From a video host**: page URL, optional TV season/episode, resolve card with variants and notes, then start.
  - **From an ID**: movie/TV toggle, TMDB id (filled from the picked title), IMDb id, season/episode for TV. It calls
    `from-id` without `host`, shows one row per server (name, adapter, quality, size, file name) and a Download button per
    row. A click calls `from-id` again with `host` and then `start`. A challenge answer shows its own amber note instead of
    a generic error. Nothing in the browser talks to the source API directly.
  Both use the same TMDB search step as the other sources.
- Every route goes through `route("admin", …)`, so only an admin can use it.

## Verification

Run the unit tests (no browser, no network):

```bash
npx vitest run src/server/webdl
```

They cover URL classification and header replay (`media.test.ts`), the three adapters against saved HTML / request
fixtures (`hosts.test.ts`), and the resolve pipeline with a fake capture and fake `fetch` (`resolve.test.ts`): master →
best variant, single media playlist, live playlist, and the "no stream" error path.

Resolve a saved capture from the command line (offline path):

```bash
WEB_DL_FIXTURE=data/voe-capture.json npx tsx scripts/webdl-resolve.ts https://voe.sx/e/EXAMPLE
```

Resolve a real page and check that the bytes exist:

```bash
npx tsx scripts/webdl-resolve.ts https://voe.sx/e/XXXX --probe
```

`--probe` fetches the first bytes of the resolved media with the replay headers and prints the status, the content type
and the first hex bytes. It marks an MPEG-TS segment (sync byte `0x47`) or an MP4 (`ftyp` box). That is a real request,
not a guess.

### What is proven, and what is not

**Live proof, Streamtape.** On 2026-12-11 the engine opened `https://streamtape.com/e/LQYwpG81BwiRGOv` in Camoufox in this
cloud VM and found the file itself; only the page URL was given.

```
host:      streamtape
page:      https://streamtape.com/v/LQYwpG81BwiRGOv
kind:      mp4
stream:    https://861134107.tapecontent.net/radosgw/LQYwpG81BwiRGOv/<signature>/<name>.mkv.mp4?stream=1
headers:   {"Referer":"https://streamtape.com/","Origin":"https://streamtape.com",
            "User-Agent":"Mozilla/5.0 (… rv:158.0) Gecko/20100101 Firefox/158.0","Cookie":"14 cookie(s)"}
challenge: none  requests: 1  took: 22.7s
probe: HTTP 206 video/mp4 16 byte(s), first hex 0000002066747970
probe: MP4 'ftyp' box: real file bytes
```

So: no challenge on this host from this IP, one media request captured, and a real MP4 came back (`HTTP 206`,
`video/mp4`, 16 bytes asked for, first bytes `00 00 00 20 66 74 79 70` = the `ftyp` box). The probe sent only the replay
headers, not a cookie jar from the operator.

**Voe did not pass.** `https://voe.sx/e/8vi96tm5uufc` ends at a DDoS-Guard page that loads **hCaptcha**
(`/.well-known/ddos-guard/h-captcha/index.js`, `hcaptcha.com`). Three fresh browser attempts of 20 s each all ended the
same way:

```
attempt 1/3 (20 s, fresh context)
loaded https://voe.sx/e/8vi96tm5uufc
challenge present (DDoS-Guard); no turnstile frame appeared in 8 s and no challenge stage was visible
hCaptcha image challenge: it cannot be solved headless (use a solved cookie or a proxy)
attempt 1: challenge never passed ...
```

The same URL returns `HTTP 403` with `<title>DDoS-Guard` to a plain curl from this IP. This is not a click that missed: an
image-selection captcha needs a human or a paid solver, and this module has neither. Voe stays fixture-only. A residential
proxy may avoid the challenge, but only a solved session cookie or a solver passes it from this IP.

**Dood: domain step proven live, stream not.** With a made-up code, `npx tsx scripts/webdl-resolve.ts
https://dood.to/e/abc123def` showed the step doing its job on the real sites:

```
dood.to: HTTP 403 (629 ms), next domain
dood.wf: HTTP 403 (529 ms), next domain
... 15 more, all HTTP 403 ...
doodstream.com: HTTP 200 → my3cloud.com (662 ms)
```

The browser then opened `https://my3cloud.com/e/abc123def`. No stream came back because the code is not a real file. I had
no live Dood file code, so the adapter itself (pass_md5 + tokenised MP4) is still **fixture-only**.

**App path, same host.** `resolveForAdmin` (the function `POST /api/admin/downloads/host` calls for
`{action:"resolve", url}`) was run against the same page with only the page URL as input. It returned a `resolutionId`,
`kind: "mp4"`, the header names `Referer`, `Origin`, `User-Agent`, `Accept`, `Cookie`, `hasCookies: true`, and the note
about the referer check. Cookie values stayed on the server; the browser gets the UUID only. The download step
(`startHostDownload`) was not run, so no file was copied into a library here.

**Source lookup: the search step is proven live, the link step is blocked.** On 2026-12-11, from this cloud IP:

```
curl 'https://primesrc.me/api/v1/s?imdb=tt0110357&type=movie'
→ HTTP 403, cf-mitigated: challenge, <title>Just a moment...
```

Through the Camoufox session the same URL came back as JSON: **10 servers** for The Lion King (Filemoon ×2, Voe ×2,
Luluvdoo, Dood, …), with keys, sizes and file names. So: the challenge pass, the in-page request and the parsing work
against the real API.

The link step did **not** pass, and now it is measured instead of guessed. With a fresh key from a fresh `/s` call
(`IJR_u`), all three strategies were tried in order:

```
strategy 1 (same context) failed:           HTTP 403, Cloudflare challenge page
strategy 2 (clearance + plain HTTP) failed: HTTP 403, Cloudflare challenge page
strategy 3 (navigate) failed:               HTTP 403, Cloudflare challenge page
error: source-challenge  The source blocked the request: every strategy got a Cloudflare challenge instead of JSON
(strategy 1: HTTP 403, Cloudflare challenge page; strategy 2: HTTP 403, Cloudflare challenge page;
strategy 3: HTTP 403, Cloudflare challenge page).
The last answer and the log are in perf/webdl-2026-12-11T14-33-27/l-failure.html.
```

What the saved page shows: Cloudflare's **managed challenge** (`challenge-platform` script, `cf_chl_*`), not a turnstile
with a checkbox. A longer run (one navigation, 90 s, four challenge rounds, 8 s poll each) still found no turnstile frame,
so there is nothing to click. The same key worked for `/s` seconds earlier, in the same browser build, from the same IP.

So `{action:"from-id"}` without `host` works live; with `host` it lists the servers and stops at the link step. The full
“title id → host page → manifest” chain is **not proven**. It needs a solved `cf_clearance` for `/api/v1/l` from a real
browser (a cookie import, not built), a residential proxy, or a change on the source side.

**Tests.** `npx vitest run src/server/webdl` → 5 files, 65 tests passed (page-URL-only cases, the Dood `/d/` code, the dead
domain fallback, the redirect chain, Mixdrop/Vidhide, the PrimeSrc fixtures: movie, episode, adapter by name, unknown
server skipped, challenge HTML, and one case per strategy: same-context JSON, same-context challenge → plain HTTP JSON,
navigate, all three blocked, cached clearance, and “a challenge is never turned into JSON”). `npx tsc --noEmit` is clean
and `npm run build` exits 0. The full suite `npm test` → 32 files passed, 2 skipped, 335 tests passed, 8 skipped (with
FFmpeg on `PATH`; without it the music tests that spawn FFmpeg fail, as before this change).

**The “From an ID” screen was not opened in a browser.** The route behind it is the same one used by the live tests above,
and the component compiles, but nobody has clicked through it: the server here needs a setup and an admin session.

**CI job not run.** There is no GitHub Actions runner here. The `webdl` job in `.github/workflows/docker.yml` was only
checked by parsing the YAML (jobs `test`, `build`, `publish`, `webdl`; `needs: test`, `timeout-minutes: 90`, builds
`docker/webdl/Dockerfile` for `linux/amd64` with `:main` and `:sha-<short>` tags and the `webdl` gha cache). Whether the
build succeeds on a runner is **unproven**.

**Docker image not built.** There is no Docker daemon in this cloud VM (`docker: command not found`, no
`/var/run/docker.sock`), so `docker/webdl/Dockerfile` is written but **not built or run**. The live proof above came from
the same components installed without Docker: Python venv with Camoufox, the GTK/ALSA/NSS libraries in a prefix, and
`LD_LIBRARY_PATH`; the image does the same thing inside the container.

**Now proven live:** the whole last mile — segmented download with the captured headers, exact size check against
`Content-Length`, ffprobe on a complete file, move into the downloads folder, `MediaFile` row — on the small plain-HTTP
MP4 and on the 1.42 GiB Streamtape file (whose import I ran separately, see the caveat above), and again after a real
`SIGKILL` mid-download where the restart continued from the saved segment offsets.

**Still not proven:** a library *match* with title, year and type, because this box has no TMDb API key (the row is
`unmatched`); the challenge click on a real Turnstile; Voe and Dood; a resume across a process restart (Range is used
inside one job only).

## Stubs and approximations

- The challenge logic is heuristic: known Cloudflare selectors and texts, one click on the Turnstile frame or on the
  centre of the challenge stage, then wait. There is no CAPTCHA solver and no paid service. A hard challenge ends as
  `challenge: unsolved`.
- The Voe payload chain and the Streamtape expression evaluator follow the current yt-dlp extractors. If a host changes
  its player, the adapter must change too; the error message says "the host changed its player, the link is dead, or the
  cloud IP is blocked".
- The Dood `pass_md5` handshake is built from the page, not from a signed API. The domain step asks the public watch
  path (`/e/<code>`); a mirror that answers only embeds can return 403 and be skipped.
- Mixdrop and Vidhide are written from the published player shapes and have **never been run against the live sites**.
  Their fixtures are hand-written.
- The challenge retries cost time: each fresh context loads the page again, so a blocked host uses the full budget. When
  the captcha vendor is hCaptcha or reCAPTCHA the script stops after the first attempt and says so, because clicking an
  image challenge cannot work.
- A per-host proxy is the only per-host tuning. There is no cookie import, so a solved session from a normal browser
  cannot be reused yet — that is also why the source's `/api/v1/l` link step still fails from a flagged IP.
- The source provider only finds the host page. Everything after that is the existing capture and adapters; if the link
  step fails, `from-id` returns the server list and the error, and the operator can still paste a page URL.
- HLS VOD now goes through `hls.ts` (segments, state file, join, remux) and has the same resume as a plain file. Only a
  live HLS playlist still uses one FFmpeg `-c copy` run, and that path has no resume. Pause still deletes the partial file,
  so a manual resume starts from the beginning even for mp4; Range is used inside one job when the connection drops, and
  the startup scan continues a job that the process stopped.
- Only one job runs by default (`WEB_DL_MAX_JOBS=1`). A job holds one browser and one FFmpeg.
- No test runs a browser. The fixtures are hand-written, not recorded from a live session. The one live run above was
  done by hand with the CLI, and its output is quoted, not stored as a fixture.
- The editor's live preview of the stream in the browser is not built; the file is downloaded, then played from the
  library.

## Known limits: what still needs you

These are not bugs in the code below; no code change fixes them from this side.

- **A datacenter IP can still be refused by Cloudflare.** The browser is the main path: headed and humanized, it lets
  the challenge page run, waits for it to clear, and clicks a checkbox challenge when one is shown. That is not enough
  when the IP itself is flagged. Then the fix is a residential `WEB_DL_PROXY` / `WEB_DL_PROXY_<HOST>` first, and the
  optional `cf_clearance` cookie + user agent (`WEB_DL_CLEARANCE`, `WEB_DL_CLEARANCE_UA`, or Admin → Settings) as a
  fallback. Nothing requires the cookie. The test page says `challenge: unsolved` when the browser did not get through.
- **`TMDB_API_KEY`** is needed for a real TMDb match (title, year, poster, folder name). Without it a download is named
  from the page title, and the import lands as unmatched.
- **Host adapters and their proof.** Voe, Streamtape and Dood follow the current yt-dlp extractors and were run by hand
  from this box. Mixdrop and Vidhide are written from the published player shapes and have **never been run against the
  live sites**. All of them are covered by hand-written fixtures only, so a player change shows up as "the host changed
  its player, the link is dead, or the cloud IP is blocked".
- **The source's link step can be blocked.** `from-id` needs the source's own `/l` call, which sits behind the same
  Cloudflare. When it fails, the server list still comes back and a pasted host page URL still works.
- **On-demand web playback is MP4 only.** An HLS or DASH source answers 501 and asks you to download it instead. The
  cache is per play session and is deleted when you leave (`WEB_DL_STREAM_IDLE_MS`).
- **A play pause resumes, a download pause does not.** Playback continues at the byte it stopped at (see below); a pause
  of a download job still starts again from zero, and a restart of the process continues a job.
- **No cookie import and no CAPTCHA solver.** A solved session from your normal browser cannot be reused as cookies, and
  an image challenge (hCaptcha, reCAPTCHA) cannot be clicked through.
- **There is no live preview** in the editor; the file is downloaded, then played from the library.

## Prove the chain on a machine the hosts block: the fixture host

The real source and the real host domains sit behind Cloudflare. A cloud IP never passes them, and the source's `l?key=`
call answers `challenge: unsolved`. That is not a gap in the code, but it hides the chain from a person who only has that
machine. So the repo carries a small host of its own: `scripts/fixtures/host-server.mjs`.

It is a real HTTP server, not a stub. Start it alone with `node scripts/fixtures/host-server.mjs` (port 8899) and it
serves:

- `/v/<id>` — a dark 1280x720 page that shows `Checking your browser...` for 900 ms, then clears it itself, adds the
  player and asks for the file. A visible `Continue` button is there from the start.
- `/v/<id>?gate=1` — the same page with the button removed and no automatic start. A 64x64 zone whose centre is 10% / 20%
  of the frame opens the player; a click anywhere else does nothing. This is the page a saved click is proved on.
- `/blocked/<id>` — the text never goes away, so the challenge budget is proved on a page that is not Cloudflare.
- `/file/<id>.mp4` — a real 25 s test clip (ffmpeg), padded with an MP4 `free` box to 8 MiB, with `Accept-Ranges: bytes`,
  `206` and a correct `Content-Range` for `a-b`, `a-` and `-n`, and `416` outside the file.
- `/api/source?imdb=<id>` — a JSON server list, so the "pick the host" step comes from a real network answer.

`src/server/webdl/hosts/fixture.ts` is the adapter for it. It is **not** in the production host list: `adapterIds()`
never shows it, and a test registers it with `registerTestAdapter()` and unregisters it afterwards. The downloader also
refuses local addresses by default; a test must pass `allowLocalHosts: true` to `resolveHostUrl` or `startCalibration`.

The real-browser proof is opt-in, like the other live files:

```
WEB_DL_LIVE=1 CAMOUFOX_PYTHON=<python with camoufox> npx vitest run src/server/webdl/hosts/fixture.live.test.ts
```

Five runs, each with a real Camoufox browser:

1. **The whole chain.** `/api/source` names one server, the browser opens the page, the overlay clears itself
   (`challenge: solved · itself`), a frame comes back for the step, the adapter picks `/file/<id>.mp4`, the manager starts
   a row, the transfer finishes, and the row ends `completed` then `imported` with 8 388 608 bytes and the fixture's own
   sha256.
2. **A seek.** `Range: bytes=<60%>-<+9>` answers `206` with `bytes 5033164-5033173/8388608`, and the same ten bytes are
   at that offset in the finished file. The transfer itself asked four segments, all `206`.
3. **The page that never clears.** The sidecar spends its click budget and reports `challenge: unsolved` — 36.4 / 37.0 / 38.9 s in a
   30 s attempt over three runs, no second browser, no endless wait.
4. **A saved calibration, then a second run.** On `?gate=1` the automatic search finds no media. A click at 10% / 20%
   (`calibration: { x: 0.1, y: 0.2, purpose: "extract" }`) opens the player and the capture says `calibrationUsed:
   "extract"`. The row is saved per host (`fixture`, domain `127.0.0.1`), a run for another host does not find it, and the
   next `resolveHostUrl` on the same page reports `used saved calibration for 127.0.0.1` and returns the file. The row's
   `uses` count goes to 1.
5. **The file is a real video.** The transfer's own ffprobe accepts it.

Checked on 2026-12-12 on this machine, two ways: **server Camoufox** (headless, `WEB_DL_HEADLESS` unset) and **headed with
`WEB_DL_HEADLESS=false` under `Xvfb :99`** — five tests passed both times, with frames on the headed path too. Database:
SQLite through better-sqlite3, `DATABASE_URL` unset (`data/rift.db`).

What the fixture cannot prove: that the real hosts and the real source accept your IP, and that their own challenge
pages look like this one. Those need the owner's home line.

## Running it on a real server: the queue and the panel

**`WEB_DL_MAX_JOBS` (default 2).** At most this many host downloads transfer at the same time. A start that finds a free
slot begins at once; another one gets the row status `queued`, a log line with its place in line
(`queued as #1 (limit 2)`), and starts in creation order when a slot frees (`starting from the queue`). Each transfer
holds one resolved stream; the queue lives in the manager and survives a hot reload.

**One job per page URL.** Starting the same page again while its row is `queued`, `downloading` or `metadata` does not
create a second copy: the existing row is returned and one log line says so. Two different pages are two jobs.

**Boot sweep.** `resumeHostDownloads()` runs the sweep before it resumes anything (`planSweep` in `webdl/queue.ts`):

- a state file whose row is gone is deleted together with its temp file and segments (`removed an orphan state`);
- a row left in `queued`, `downloading` or `metadata` with no state file and no live transfer becomes `interrupted`
  (`marked interrupted (no transfer, no state file)`), so the panel can resume or cancel it;
- a row with a state file is the durable resume: it continues from its segment offsets as before.

**Cancel** (the square button on a queued or running host row) calls `DELETE ?deleteFiles=1`: it stops the transfer or
leaves the queue, removes the temp file, every `<job>.seg.*`, the state file, and then the row. **Pause** also deletes the
temp files; **Resume** calls the existing resolve-and-continue path and goes back through the queue.

**The Downloads page** shows, for a host row: the status badge (`queued`, `downloading`, `interrupted`, `imported` or
`error`), percent from the row, the measured MB/s (`↓`), `web host · no peers` instead of peers/ratio, the error text
when it failed, and a Cancel button while it is queued or running. Resume appears for `interrupted`, `paused` and `error`.
The speed line appears only for `downloading` and `metadata`, so a queued row shows the badge and no `0 B/s`.

![A host download card with its note line above the error](images/admin-downloads.png)

The `note` line (here `challenge cleared after the click in 5.8 s`) is one line of small muted text above the error: it
fits the card at 1440 px with no overflow and no layout shift, measured in the browser on 2026-12-12.

### The Downloads page, clicked through in a browser (2026-12-11)

`scripts/webdl-ui-proof.py` gained a Downloads phase (`UI_PHASE=downloads-running` and `UI_PHASE=downloads-interrupted`).
It logs in as the admin, opens Admin → Downloads, asserts each row and screenshots it into `perf/webdl-ui/`:

| Step | What it asserts | Screenshot |
| --- | --- | --- |
| panel opens | the host rows are on the page | `14-downloads-panel.png` |
| running | badge `downloading`, `42.8%`, `↓ 2.8 MB/s`, `web host · no peers`, a Cancel square | `15-downloads-running.png` |
| queued | badge `queued`, `0.0%`, no `↓` line, a Cancel square | `16-downloads-queued.png` |
| failed | badge `error` and the reason `Segment 3 stopped at 12000000 of 48000000 byte(s): socket hang up.` | `17-downloads-failed.png` |
| interrupted | badge `interrupted` and a Resume (play) button | `18-downloads-interrupted.png` |
| Resume | the same Streamtape row goes to `downloading` after the click | `19-downloads-resumed.png` |
| Cancel | the row is gone after the click (temp files and state deleted) | `20-downloads-cancelled.png` |

All 7 steps passed. The running row was a real Streamtape download (`UI proof streamtape`) and the interrupted row was the
same page stopped with `SIGKILL`, its state file removed and the app restarted, so the boot sweep marked it `interrupted`
(`[webdl] UI proof interrupted: marked interrupted (no transfer, no state file)`). **Resume on that row was real**: it
resolved the page again and the row went back to `downloading`; Cancel then removed it. **Stubbed:** the `queued` row and
the `failed` row were rows written straight into the database (names `Fixture queued job`, `Fixture failed job`), because a
second queued host job needs a second Streamtape page and this box has one; their badge and text are what the API returns
for those rows, but no transfer ran for them.

### The soak that was run here

Three jobs started from one process with `WEB_DL_MAX_JOBS=2`: one real Streamtape page (`LQYwpG81BwiRGOv`, capped at
25 MB so it ends quickly) and two real public MP4s (`download.samplelib.com/mp4/sample-5s.mp4`, 2,848,208 bytes, and
`www.w3schools.com/html/mov_bbb.mp4`, 788,493 bytes) opened directly as streams.

- Queue: `Soak Streamtape (capped): starting (1/2 transfer(s) active)`, `Soak sample A: starting (2/2 transfer(s) active)`,
  `Soak sample B: queued as #1 (limit 2)`, then `cmxj6toc…: starting from the queue (2/2 active)` when a slot freed. Both
  sample files arrived with 9 requests on 8 connections in about 3 s.
- Duplicate: starting sample A a second time logged `… is already downloading as "Soak sample A" (cmxj6to8o…)` and returned
  the same id (`same id: true`).
- Cancel: a running job cancelled 120 ms after its start left `leftover after cancel: false` and an empty `temp` folder
  (this first exposed a race: the aborted transfer wrote its state file just after the cleanup, so `cancelHostDownload`
  now sweeps until nothing is left).
- Sweep at boot: `[webdl] removed a stale state and its segments: …cmxj6to4i….part` (its row had already failed) and
  `[webdl] Soak kill streamtape: marked interrupted (no transfer, no state file)`.
- `SIGKILL` on the app during the Streamtape transfer left a state file claiming 248,573,547 bytes in 8 segments; the boot
  logged `resuming Soak kill streamtape (cmxj70fda…) from 248573547 byte(s)`. In that run the transfer then restarted at
  byte 0: the runner resolved the page first and `downloadFile` never used the stored URL, so the offsets were dropped.
  That is the bug fixed in the next chunk (see *Durable resume across a restart* and the 16:33 proof, where every segment
  continued at its offset). Cancelling that run removed the 8 segment files, the temp file and the state
  (`cancelled, temp files and state removed`, folder empty, no `ffmpeg`/Camoufox left in `ps`).

The Streamtape page itself resolves (about 18 s) and serves ranged 206 responses; the 25 MB cap ends it with
`The file is larger than the 25 MB cap for this run.`, which is the expected cap behaviour, not a failure of the link.

### Tests for the queue and the panel

`queue.test.ts` (11): the default of 2 and the guard against 0, two slots then a FIFO line, slot release to the next in
line, no duplicate id, promote and remove, the reusable statuses, the boot sweep (mark, keep, orphan), and the panel labels
and buttons. `cleanup.test.ts` (3): the temp file, all segments and the state file go, another job's files stay, a
missing file is not an error, and `hasJobFiles` reports a leftover until it is gone. `transfer.test.ts` gained four resume
tests: the stored URL is used and every segment asks from its own offset (the fresh URL is never requested), a `410` raises
`expired-url` and keeps segments plus state, a changed total restarts from zero, and a `200` to a nonzero offset restarts
from zero.

## On-demand web playback: a small cache, the same player

A web host item plays through `Player` (`src/components/player/player.tsx`) with `web`, the same component the torrent
stream uses: same controls, same subtitle list, same saved position, same next-episode and source label. There is no
second player and no new styling. The player only sees a plain progressive HTTP URL; the proxy answers with
`Accept-Ranges: bytes`, `Content-Length`, the right `Content-Type` and `206` plus `Content-Range` for a range.

**One cache per play session** (`src/server/webdl/streamcache.ts`, under `<downloadDir>/temp/streams/<session id>/`):

| Rule | What happens |
| --- | --- |
| `WEB_DL_STREAM_PREFETCH` (default `4194304`, 4 MB) | On start, the first bytes are fetched before the player asks: `[ondemand] stream <id>: prefetch 4.0 MB in 1.6 s`. |
| A range | Served from the cache when it is there. A seek to a missing range fetches **only that range**: `not cached 753303552-757497855, fetching that range now`, then `host range … kept`. |
| Sequential playback | When the player is at the cached edge, the cache grows forward in the background by the prefetch size, so a film plays ahead of the playhead. |
| `WEB_DL_STREAM_CACHE_MB` (default `512`) | Cap per session. The oldest ranges go first; the range being played is never removed: `cap 512.0 MB reached, trimmed N range(s), X MB`. |
| `WEB_DL_STREAM_IDLE_MS` (default `600000`, 10 min) | A play session is any `POST /api/ondemand/web/<id>/beat` (the player sends one every 15 s) or any range request. After this long with neither, the sweep deletes the session's files: `stream <id>: idle 600 s: cache deleted (X MB)`. The same sweep runs once at boot for folders a crash left. |
| Stop / cancel | `DELETE /api/ondemand/web/<id>` deletes the cache at once (`cancelled cache deleted`). |
| Open ranges | The host caps one answer at about 4 MB, so `Range: bytes=N-` is answered as one bounded `206` chunk (`Content-Range: bytes N-M/total`); the player asks for the next chunk as it plays, like a CDN. |
| Pause → play | The session remembers the byte after the last one it sent (`src/server/webdl/playback.ts`). A request with no `Range` header — what a paused player sends — continues there, not at byte 0: `[ondemand] web <id>: pause resumed at byte 4194304 (no Range header)`. |
| Seek | A `Range` header starts at the byte it asks for; only the bytes the cache does not have are fetched. |
| Host link expiry | The link lives five minutes (the link cache TTL). Older than that, or refused by the host (401/403/410), it is resolved again **once** and the same byte offset is served from the new URL: `host link resolved again for <host>`. The ranges already on disk stay valid. |

The admin download path is untouched: it still downloads the whole file into the library like the torrent wizard.

### Proof in the browser (2026-12-11)

`scripts/webdl-ui-proof.py` has a `stream` phase (`UI_PHASE=stream`, `UI_LOCAL_FILE=<id>`). It logs in as admin, opens the
Play entry for a library title with a stored web page (`/stream/start?type=movie&tmdbId=8587`) and plays it:

| Step | Result | Screenshot |
| --- | --- | --- |
| playback | `currentTime` passed 10 s in the normal player | `perf/webdl-ui/21-web-player.png` |
| duration | the player read `7367.4` s from the file | (same shot) |
| seek | asked 3684 s, then `currentTime 3689.7 s` — playback continued there | `perf/webdl-ui/22-web-player-seek.png` |
| design match | the same player for a library file, same controls and layout | `perf/webdl-ui/23-local-player-compare.png` |

Server log from the same run, with `WEB_DL_STREAM_IDLE_MS=20000` for the test:

```
[ondemand] web bccabd39f972f24eefe8: streamtape -> 1526089411 byte(s) (video/mp4)
[ondemand] cache bccabd39f972f24eefe8: host range 0-4194303 (4.0 MB) kept
[ondemand] stream bccabd39f972f24eefe8: prefetch 4.0 MB in 0.4 s
[ondemand] cache bccabd39f972f24eefe8: not cached 753303552-757497855, fetching that range now
[ondemand] cache bccabd39f972f24eefe8: not cached 757497856-761692159, fetching that range now
[ondemand] stream bccabd39f972f24eefe8: idle 24 s: cache deleted (180.0 MB)
```

The seek fetched two ranges at the middle (8 MB), not the whole film. After the browser closed, the heartbeat stopped and
the idle sweep deleted 180 MB of cache. **Stubbed / not exercised:** the TMDb lookup is not configured in this box, so the
torrent step of the Play call always fails first and the web page is the fallback; the screenshot comparison uses a
library file (same `Player`, direct play) because no torrent can be started here. The 20 s idle limit is a test value, not
the 10 min default.

## Prove the Cloudflare challenge on your own home connection

This build machine sits in a datacenter, and Cloudflare treats that IP with suspicion: the source link call and some hosts
answer with a turnstile that never shows a checkbox to a headless browser. A home connection is normally treated as a
person. Prove it there like this:

1. On the machine at home, start the app with the sidecar installed (`python3 -m pip install 'camoufox[geoip]' &&
   python3 -m camoufox fetch`), then open `/admin/test` as an admin.
2. **Headless first.** Run `tt0241527`. The clearance step now says in one sentence what the challenge did and how long it
   took, for example `challenge cleared itself in 3.2 s`, `challenge cleared after the click in 5.8 s` or
   `challenge: unsolved after 20.0 s`. No `docker logs` needed.
3. **If it is unsolved**, run again with a real window: `WEB_DL_HEADLESS=false` and a desktop session (or `Xvfb`, which the
   `-webdl` image starts for you when `XVFB_DISPLAY` is set). A visible window renders the turnstile checkbox that a
   headless one often misses.
4. **Still unsolved?** Use the manual path: press `calibrate` on the failed row and click the tick box yourself. If the
   click clears it, the point is saved for that host and the next run applies it automatically.
5. **Save the clearance instead**, when you want no browser at all: pass the `cf_clearance` cookie of your own browser in
   Settings, or `WEB_DL_CLEARANCE=cf_clearance=…` plus the matching `WEB_DL_CLEARANCE_UA`. Cloudflare checks the pair.
6. Write down the result in this file: host, date, the clearance sentence, and the probe line. A host counts as proven only
   when the probe shows `HTTP 200/206`, a media content type and the first bytes of a real file.

## Getting past Cloudflare with your own browser (no proxy)

Source and host pages sit behind Cloudflare's "Just a moment..." check. Solving it in this server's headless browser is
not reliable, so the admin can solve it once in a normal browser and give Rift the result:

1. Open the source site (the page `WEB_DL_SOURCE_URL` points at, `https://primesrc.me` by default) in your own browser
   and wait until the film/series page loads normally.
2. Open the browser's developer tools → **Application** (Chrome/Edge) or **Storage** (Firefox) → Cookies → the site.
   Copy the value of the cookie named **`cf_clearance`** (name and value, e.g. `cf_clearance=abc123…`).
3. Copy your browser's user agent from the same browser: type `navigator.userAgent` in the console, or read the
   **User-Agent** request header in the Network tab.
4. Paste both in **Admin → Settings → Video-host clearance**, then **Save changes**. (Headless setups can use
   `WEB_DL_CLEARANCE` and `WEB_DL_CLEARANCE_UA` instead; the Settings pair wins when both are set.)

Rift stores the pair in the settings table, so it survives a restart. It restores the cookies **and** the user agent in
the Camoufox context before the source page and before every host page, sends the same pair on the in-page `/l?key=`
call, and uses the user agent on the plain server-side source request too. The value is never printed: the test mode
shows one extra **Clearance cookie** step (`clearance saved (cf_clearance, from Settings)` or `no clearance saved`),
and every server row starts with `with clearance` or `no clearance`.

If a request that used the pair answers **401 or 403**, Rift deletes the pair, logs one line
(`[webdl] clearance expired: <host> answered HTTP 403`) and runs the normal challenge path without it. Nothing about a
failed or challenge page is cached, so the next attempt starts clean. A browser cookie expires on its own schedule
(usually 30 minutes to a few hours); paste a new one when the rows say `no clearance` again.

## The host adapters, and the six new families

Every adapter implements the same interface: `matches`, `pageUrl` and `pick(ctx)`, where `pick` sees the page HTML and every
media request the browser made. `hosts/index.ts` is the list; the source server name maps to an adapter there.

| Adapter | Hosts | How it finds the stream | Source names |
| --- | --- | --- | --- |
| `primevid` | primevid.to/.net/.cc/.pro/.stream | JW Player `sources:[{file}]`, else the captured request | PrimeVid A, PrimeVid B |
| `luluvdo` | luluvdo.com, luluvdoo.com, .to | unpacks the Dean Edwards `eval(function(p,a,c,k,e,d)…)` block, then the JW config | Luluvdoo |
| `vidmoly` | vidmoly.to/.me/.net/.biz/.cfd | JW config on `/embed-<id>.html`, else the captured request | Vidmoly |
| `vinovo` | vinovo.to/.si/.me/.bz | DoodStream clone: `/pass_md5` handshake + the tokenised MP4 the player asks for | Vinovo |
| `vidara` | vidara.to/.so/.si | DoodStream clone, same pick | Vidara |
| `streamplay` | streamplay.to/.pw/.cc/.cfd | DoodStream clone, same pick | Streamplay |

The shared code is `hosts/players.ts` (JW config reader, packed-JS unpacker, `pass_md5` reader, replay headers) and
`hosts/family.ts` (the two adapter factories). The existing voe/dood/streamtape/mixdrop/vidhide adapters are untouched.

**Honest note on the fixtures:** the host pages need an embed code and the source's link call is still behind Cloudflare,
so the unit fixtures are representative snippets built from the published player structures (a JW config, a real packed
block produced by the packer's own algorithm, a DoodStream pass_md5 page), not files downloaded from the hosts. Each
adapter is covered for the good page and for a blocked page; a live resolve of these six is not proven yet.

## The source link call goes through the browser page

`GET {base}/l?key=KEY` answers a Node request with a Cloudflare `403` and `<title>Just a moment...</title>`. It is now
asked from inside a real page (`fetchJsonFromPage` in `sources/session.ts`):

1. open the link URL itself in Camoufox — that page is where Cloudflare puts the "Verify you are human" checkbox —
   and let the existing challenge helper click it once;
2. read the JSON from the document when the page navigated to the endpoint, otherwise ask again with
   `fetch(url, { credentials: "include" })` inside that page;
3. fail with one sentence (`The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be
   clicked).`) when it does not clear, so a server can be skipped and the next one tried, never hang;
4. return the page's cookies and `User-Agent`. They join the stored media headers (`resolveHostUrl` gets
   `linkSession`), because the host checks the session that asked for the link;
5. the resolved host link is cached as before: 5 minutes, keyed by the host page URL, and a cached link that answers
   `401/403/404/410` is deleted and resolved again.

The test mode tried every server of the source in order and keeps one row per server (name, adapter, outcome, reason,
media host) in the same table style as the panel. `WEB_DL_TEST_TIMEOUT_MS` raises the 3 minute run limit for that full
table (the run below used 900 s; `WEB_DL_TIMEOUT_MS=20000` kept each link try short).

The rows run in parallel: `WEB_DL_TEST_CONCURRENCY` sets how many at once (default 3, hard max 4), and every row keeps its
own Camoufox process, so no two rows share a browser. The table stays in the source's order. A run that stops (Stop
button, time limit) kills the browser process group of every running row; the rows that never started say `not reached:
the run stopped before this row got a browser`. At the end, one line under the two cards gives the totals and each distinct failure reason with its row count, for
example:
`21 row(s) · 0 resolved · 13 failed · 8 not reached · reasons: <reason> (13)`.

### Real result for `tt0241527`, all 21 servers (2026-12-11, parallel rows)

**All 21 rows finished inside the 900 s limit: 490 s, 0 resolved.** The concurrency default was 3. This box has **no
clearance cookie**, so every row failed at the source's link call with the same Cloudflare sentence. The one-line summary
was:

`21 row(s) · 0 resolved · 21 failed · 0 not reached · reasons: The source's link page stayed behind a Cloudflare challenge for 20 s (no chec… (21)`

| # | Server | Adapter | Outcome | Reason |
| --- | --- | --- | --- | --- |
| 1 | PrimeVid A | primevid | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 2 | PrimeVid B | primevid | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 3 | Filemoon | vidhide | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 4 | Filemoon | vidhide | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 5 | Filemoon | vidhide | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 6 | Filemoon | vidhide | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 7 | Voe | voe | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 8 | Luluvdoo | luluvdo | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 9 | Luluvdoo | luluvdo | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 10 | Dood | dood | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 11 | Dood | dood | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 12 | Dood | dood | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 13 | Streamtape | streamtape | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 14 | Streamtape | streamtape | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 15 | Streamtape | streamtape | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 16 | Vidmoly | vidmoly | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 17 | Vidmoly | vidmoly | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 18 | Vinovo | vinovo | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 19 | Vinovo | vinovo | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 20 | Vidara | vidara | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |
| 21 | Streamplay | streamplay | failed | The source's link page stayed behind a Cloudflare challenge for 20 s (no checkbox could be clicked) |

The source lookup itself worked (21 servers, `cache hit`). What failed is Cloudflare's Turnstile widget on
`/api/v1/l`: it draws the "Verify you are human" checkbox but its iframe never appears in the DOM, so
`input[type=checkbox]`, the label lookup and the `#cf-chl-widget-…` click all find nothing to click, and the page stays
on `Just a moment...` for the whole run.

**A headed window does not change this.** The same run with `WEB_DL_HEADLESS=false` on an Xvfb display opens a real
1280x800 window, loads the page and logs `headed window 1280x800`, but the page still says `Just a moment...`: the
widget is drawn inside a closed shadow root, so `document.querySelectorAll('iframe')` returns 0, there is no
`.cf-turnstile` element in the light DOM, and a mouse click on the drawn checkbox does nothing. The wall is the flagged
datacenter IP, not the headless flag. A residential proxy (`WEB_DL_PROXY`) or a solved `cf_clearance` cookie is the way
past it. Headless stays the default.

## Admin → Test mode: watch the browser work

`/admin/test` (in the admin nav) runs the real pipeline once and shows every step: the source lookup for the id, the
first server a host adapter handles, the host page in Camoufox with live screenshots, a ranged probe of the captured
media URL, and the headers needed to replay it.

- **The form:** IMDb or TMDb id (prefilled with `tt0241527`, Harry Potter and the Sorcerer's Stone), movie/TV, season and
  episode for TV, and an optional **host page URL**. Leave that empty to ask the source for a link; fill it to open a
  known host page when the source's link call is blocked (a hand-given page always opens the browser, so it never takes
  the link cache).
- **Steps and states:** each step is pending, running, pass, fail, or info. `info` means there is nothing to prove for
  that step. A fail carries one plain sentence, for example `The source refused the Filemoon link with a Cloudflare
  challenge, so the host page never opened.` The source and host link steps show `cache hit (age)` or `cache miss`.
  Only one step is running at a time; when the run ends no step stays running.
- **The clearance step** is optional. The saved `cf_clearance` cookie is a fallback only, never a requirement: the
  Camoufox browser waits for the challenge page, lets it clear by itself, and clicks the checkbox when one is shown. The
  step is `pass` only when a cookie is saved and this run replayed it; without one it is `info` with the sentence
  "no clearance saved: the browser must pass the challenge", never a green pass, and the run still passes.
- **A failed request is never just "fetch failed".** Every network failure names the URL that was called, the HTTP status
  when there was one, the real cause (DNS, connection refused, connection reset, timeout, TLS, proxy, Cloudflare block),
  how long it waited and how many attempts it made, and then one thing to do next. A row adds the request it made:
  `… (request: https://primesrc.me/api/v1/l?key=…)`. The same sentence goes to the server log, so `docker logs rift`
  shows it too. Transient failures (connection reset, timeout, HTTP 5xx) are retried three times with a short backoff;
  a 4xx is never retried. When `WEB_DL_PROXY` or `WEB_DL_PROXY_<HOST>` is set, the plain Node request to the source is
  skipped: only the browser path runs, because a Node request cannot use the proxy and must not go out direct.
- **Servers tried:** every row carries its own state, drawn as that state's badge: `pending` (not started yet),
  `running` (its browser is open), `resolved`, or `failed` (with the real reason). A row can never show `failed` before
  it started, and the badge always matches its sentence. The summary line counts resolved, failed and not reached from
  these states.
- **The browser view:** the panel follows the step that owns the browser and shows the frames as they arrive. Every
  step that had a browser keeps its last frame after the step and after the run: it appears as a small thumbnail under
  that step, and a click puts it back in the panel. A step with no browser says so in plain words instead of showing an
  empty box.
- **What each step shows in the panel:**

  | Step | Panel |
  | --- | --- |
  | 1 Source lookup | no browser: the sentence says there is nothing to show |
  | 2 Pick the host | live frames, one browser per row (up to `WEB_DL_TEST_CONCURRENCY`) |
  | 3 Open the host page | the winning page's last frame, kept after the step |
  | 4 Probe the media URL | no browser: HTTP status, bytes and Content-Range are in the step text |
  | 5 Headers for replay | no browser: the header names are in the step text |
  | 6 Clearance cookie | no browser: whether a cookie is saved, never its value |

  Frames live in memory only. The runner keeps the last 40 for the live panel plus one per step, the page polls every
  250 ms, and nothing is written to disk.
- **Limits:** admin only, one run at a time (a second press gets `a test is already running`), a hard 3 minute limit that
  closes the browser and marks the run failed, and a Stop button that kills the whole process group (Python sidecar and
  Camoufox) so no hidden browser stays behind.
- **The link it finds** is stored in `WebCache` like any other resolve, so the downloader can use it for five minutes.

### Real result from this box (2026-12-11)

Two runs, both against the real source, 10/10 UI assertions passed:

1. **Source run (no host page).** Step 1: `21 server(s): PrimeVid A, PrimeVid B, Filemoon ×4, Voe, Luluvdoo ×2,
   Dood ×3, Streamtape ×3, Vidmoly ×2, Vinovo ×2, Vidara, Streamplay · cache hit`. Step 2: `Filemoon → vidhide (first
   supported) · skipped: PrimeVid A, PrimeVid B, Luluvdoo ×2, Vidmoly ×2, Vinovo ×2, Vidara, Streamplay (no adapter)`.
   Step 3 failed: `The source refused the Filemoon link with a Cloudflare challenge, so the host page never opened.` That
   is the source's link endpoint answering HTTP 403 with a challenge page from this cloud IP, not the host.
2. **Host page run** (`https://streamtape.com/e/LQYwpG81BwiRGOv`): step 3 passed and opened the real page, **21 frames
   arrived and 17 were different** (SHA-1 of the JPEG data), the first at 8.2 s. Step 4: `HTTP 206 · 1024 byte(s) read ·
   Content-Range bytes 0-1023/1526089411 · video/mp4 · first 16 bytes 00 00 00 20 66 74 79 70 69 73 6f 6d 00 00 02 00`
   (`ftypisom`). Step 5: `Referer · Origin · User-Agent · Accept · Cookie: [redacted]`. Outcome: passed.

Screenshots: `perf/webdl-ui/30-test-mode-idle.png`, `31-test-mode-real-blocked.png`, `32-test-mode-real-end.png`,
`33-test-mode-running.png` (mid-run, browser visible), `34-test-mode-end.png` (outcome). After the proof, `ps` showed no
`camoufox` or `capture.py` process left.

## Cached lookups: the same question is asked once

Three expensive answers are kept in SQLite (`WebCache`: `key`, `value` (JSON), `expiresAt`, `storedAt`), so they survive a
restart. `src/server/webdl/cache.ts` reads and writes them; `boot.ts` sweeps the table on start.

| Kind | Key | Lifetime | Env var |
| --- | --- | --- | --- |
| Source server list | type + `imdb:`/`tmdb:` id + season/episode + source base URL | 7 days | `WEB_DL_SOURCE_TTL_MS` (default `604800000` ms) |
| Resolved host link | the host page URL (stores the media URL, its headers and the total) | 5 min | `WEB_DL_LINK_TTL_MS` |
| TMDb title | id + type (`movie`/`tv`) | 7 days | `WEB_DL_TMDB_TTL_MS` |

The server list is kept for **one week** by default, so a second lookup of the same title in that window starts no browser
at all (`source cache hit (2 h): no network call`). `WEB_DL_SOURCE_TTL_MS` changes the lifetime; the host-link cache stays at
five minutes (`WEB_DL_LINK_TTL_MS`).

**Never cached:** a non-200, a challenge page, an empty server list, an empty link, an expired link or any error. A lookup
that throws writes nothing; an empty list fails the `keep` check; a live stream link is never stored. A failed or empty
lookup is asked again next time, so a source that was down for a moment never sticks for a week.

**A cached link skips the browser.** With a fresh link entry no Camoufox process starts at all: the download or the stream
replays the stored URL and headers. Before a link is served, the host gets one `Range: bytes=0-0`:

- `401/403/404/410` → the entry is deleted and the page is resolved again
  (`host link cache hit (3 min) but the host answered HTTP 410: resolving`);
- a different total from the stored one → deleted and resolved again
  (`host link cache hit (2 min) but the total changed (1526089411 -> 1200000000): resolving`);
- a network error does not throw the entry away.

Every read logs its hit or miss with the age: `host link cache hit (4 min): no browser started`, `host link cache miss:
resolving`, `source cache hit (2 h): no network call`, `tmdb cache hit (3 d): no network call`.

**Clean-up.** Expired rows are deleted when they are read and by the boot sweep; one line says how many went
(`[webdl] cache sweep: removed 3 row(s)`). `WEB_DL_CACHE_MAX_ROWS` (default 2000) caps the table: after a write, the oldest
rows above the cap are deleted (`[webdl] cache max rows 2000: removed 12 oldest row(s)`).

### Proof: the same Streamtape page, twice (2026-12-11)

`resolveHostUrl` was called twice in one process, then a download was started in a **new** process (empty in-memory state):

```
[webdl] host link cache miss: resolving
[proof] resolve #1: 20.01 s, url=https://861134107.tapecontent.net/radosgw/LQYwpG81BwiRGOv/F9FxcwfQ12yC…
[webdl] host link cache hit (0 s): no browser started
[proof] resolve #2: 0.56 s, url=https://861134107.tapecontent.net/radosgw/LQYwpG81BwiRGOv/F9FxcwfQ12yC…
```

A new process then started a real download from that cached link:

```
[webdl] host link cache hit (6 s): no browser started
[webdl] Cache proof streamtape: starting (1/2 transfer(s) active)
[proof] download started in 0.69 s: cmxj8xono0000pwtk50hrn709 downloading
[webdl] segment 0: has 0 byte(s), asked Range bytes=0-190761176, got HTTP 206 Content-Range bytes 0-190761176/1526089411
… segments 1-7 the same, all 206 with Content-Range …
```

**20.01 s with the browser, 0.56 s from the cache (36× faster); the download started in 0.69 s with no browser.** The proof
download was capped at 8 MB and cancelled, so no 1.5 GB file was left behind. What was not exercised live: the link-410
invalidation and the total-change rule (both covered by unit tests), and the TMDb hit line (no TMDb key in this box, so
`getMovie`/`getTv` were not called against the real API).

## On-demand playback: which source plays (`Stream source`)

Settings → On-demand streaming has a **Stream source** select with exactly three values, stored in the same settings
rows as `onDemandMaxStreams` / `onDemandAccess` (key `streamSource`, default `both`):

| Value | What an on-demand stream does |
| --- | --- |
| `torrent` | Peer-to-peer streaming, exactly as before. No web host is touched. |
| `web` | Never starts a torrent. The stored web host page is resolved with the Camoufox capture and proxied to the player. No stored page → `404 No web host source for this item.` |
| `both` | Torrent first. When the torrent path cannot start (no source, no peers, any failure), one log line says why and the stored web host page is used instead. |

A file that is already in the library **and on disk** is served by the library player under every setting. The order lives
in `src/server/ondemand-source.ts` (`planOnDemand` / `startOnDemand`) with every side effect injected, so each value and the
fallback are unit-tested without a torrent client, a browser or a database.

The stored page needs no new column: a host download already keeps it in `Download.magnet = "webdl:<pageUrl>"`, written
by the downloader. `src/server/ondemand-db.ts` reads it for a title (newest row with that TMDB id) or for a file (the row
whose `savePath` is that file).

Endpoints:

- `POST /api/ondemand/auto` — Play on a title. Answers `{ stream: <torrent view> }` (unchanged bytes for `torrent`),
  `{ local: { fileId } }`, or `{ web: { id } }`.
- `POST /api/ondemand/item` — the same choice for one library file (`{ mediaFileId }`).
- `GET/POST/DELETE /api/ondemand/web/:id` — status, heartbeat, stop. `GET /api/ondemand/web/:id/info` — player bootstrap.
- `GET /api/ondemand/web/:id/file` — range proxy to the host with the captured `Referer` / `Origin` / `Cookie` /
  `User-Agent`. It plays directly; a server transcode is not offered for this path.

Only a plain `mp4` web stream can be played this way. An `hls` or `mpd` web stream answers `501` and asks you to add the
item to the library, where the HLS segment path handles it.

**Live proof, 2026-12-11.** A seeded admin on a temp SQLite database, `next start` on port 3123, the real Streamtape page
`https://streamtape.com/e/LQYwpG81BwiRGOv` stored as `webdl:<pageUrl>` on three items (file on disk, file missing, no
source). The UI saved each value, reloaded, and the select still showed it. Then the endpoints:

```
== torrent ==
POST /api/ondemand/item {mediaFileId: <missing web item>} -> 500 {"error":"This item has no torrent source; it is a file in the library."}
POST /api/ondemand/auto {movie, 8587}                    -> 502 {"error":"Could not look this title up on TMDB"}
POST /api/ondemand/item {mediaFileId: <file on disk>}    -> 200 {"local":{"fileId":"…"}}

== web ==
POST /api/ondemand/item {mediaFileId: <missing web item>} -> 200 {"web":{"id":"735eefa31674b395ce44"}}
GET  /api/ondemand/web/735eefa3…                         -> ready, bytes=1526089411
GET  /api/ondemand/web/735eefa3…/file (Range 0-99)       -> 206 bytes 0-99/1526089411 video/mp4, 100 bytes
POST /api/ondemand/item {mediaFileId: <no source>}       -> 404 {"error":"No web host source for this item."}
POST /api/ondemand/item {mediaFileId: <file on disk>}    -> 200 {"local":{"fileId":"…"}}

== both ==
POST /api/ondemand/item {mediaFileId: <missing web item>} -> 200 {"web":{"id":"8c1ee8f1c357796e8c73"}}
POST /api/ondemand/auto {movie, 8587}                    -> 200 {"web":{"id":"c46d24891a8421f6f487"}}
POST /api/ondemand/item {mediaFileId: <file on disk>}    -> 200 {"local":{"fileId":"…"}}

server log:
[ondemand] web 735eefa31674b395ce44: streamtape -> 1526089411 byte(s) (video/mp4)
[ondemand] torrent failed (This item has no torrent source; it is a file in the library.): falling back to the web host https://streamtape.com/e/LQYwpG81BwiRGOv
[ondemand] torrent failed (Could not look this title up on TMDB): falling back to the web host https://streamtape.com/e/LQYwpG81BwiRGOv
```

The `web` call really opened Streamtape in Camoufox and proxied a 100-byte range from the 1,526,089,411-byte MP4. The
torrent path itself was **not** exercised with a healthy swarm: with no TMDB key the title search fails before it starts,
and a library item has no torrent row. Playback of the proxied stream in the browser player was not watched.

Screenshots of the setting after each save and reload: `perf/webdl-ui/11-settings-torrent.png`,
`perf/webdl-ui/12-settings-web.png`, `perf/webdl-ui/13-settings-both.png`.

## UI proof: the wizard with a real click

`scripts/webdl-ui-proof.py` (run it from the repo root with the Camoufox Python environment) drives the real app with Playwright and takes a screenshot per step. A temp SQLite database
(`data-ui/ui.db`, migrated with `prisma migrate deploy`) held a seeded admin (`admin` / a random test password) and
`setupComplete: true`, so `/login` and `/admin/media/new` worked like a normal install. The app ran from `next build` +
`next start -p 3123`.

What was **stubbed** for this click-through: the TMDB search answer, the source's `from-id` answer (one Streamtape row) and
the `start` call. The request bodies were checked, so the wizard's own sequence is real:
`tmdb-search -> from-id (no host) -> from-id (host=Streamtape) -> start`. A live challenge was **not** part of this run.

Steps that passed (11/11):

| Step | Proof | Screenshot |
| --- | --- | --- |
| login form is shown | `/login` renders both fields | `perf/webdl-ui/01-login.png` |
| admin login | redirect to `/profiles` | `perf/webdl-ui/02-after-login.png` |
| add media opens | heading `Add media` | `perf/webdl-ui/03-add-media.png` |
| From an ID card | opens `Which movie or TV show is this?` | `perf/webdl-ui/04-from-an-id-title-step.png` |
| movie/TV toggle | select goes `tv` then `movie` | `perf/webdl-ui/05-type-toggle.png` |
| TMDB hit | the stub answer renders | `perf/webdl-ui/06-search-hit.png` |
| ID step | picked title and `TMDB id 8587` | `perf/webdl-ui/07-id-step.png` |
| server row | `Servers (1)` and the Streamtape row | `perf/webdl-ui/08-servers.png` |
| Download on the row | `Download started` card | `perf/webdl-ui/09-download-started.png` |
| console | no errors, no page errors | — |

The screenshots and the script output are the record here (`perf/` is gitignored, so the files stay local). The browser was
the Playwright Firefox build via Camoufox's Python API, because Chromium in this box has no `libgbm` and no system fonts;
Camoufox brings its own font set, so the text in the screenshots is real.

## The generic engine: a host it has never seen

The owner asked for one engine that gets the stream from any video host, so a new host needs no new adapter. It lives in
`src/server/webdl/generic.ts` and runs in two places: when no adapter matches the link, and when the matching adapter finds
nothing. A host is never named in the engine: the adapter still goes first, because it knows the site and is faster.

### What it records

A generic session keeps everything the browser does, not only the media-looking requests: url, method, status, content type,
bytes, referer, user agent, the cookies of that host, and the redirect a response came through. The page and the browser
context (workers, service workers) are both watched, so a request the page makes from its own code, or the segments behind a
blob url in an MSE player, are in the list. The browser starts the video, keeps the pointer moving, and records the session
for `GENERIC_PLAY_S` (8 s) after the player appears. When an adapter found nothing, the engine works on the
adapter's own capture first; if that shows nothing either, it runs one more session of its own (`GENERIC_PLAY_MS`, also
`8000` ms of play) before the row gives up. The settings apply as everywhere: the job's timeout,
concurrency 1, headless, proxy, the humanizer, the container guard.

### The candidate order

`rankCandidates` sorts what the session held, best first:

| Order | Kind | How it is recognised |
| --- | --- | --- |
| 1 | HLS master | `.m3u8` whose body has `#EXT-X-STREAM-INF` |
| 2 | HLS media | `.m3u8` (or `application/vnd.apple.mpegurl`, `application/x-mpegurl`) with `#EXTINF` |
| 3 | DASH | `.mpd` (or `application/dash+xml`) |
| 4 | Direct file | `.mp4`, `.webm`, `.mkv`, `.mov`, or `video/*` content type; a file under 128 KB is ignored, so an error page with a video name does not win |
| 5 | Segments | `.ts`, `.m4s`, `.mp4` fragments named by the player, used only when nothing above is present |

A candidate scores on its content type, its real response bytes, and (for a playlist) the duration the playlist declares.
Status 4xx/5xx answers and POSTs are dropped. A master playlist is followed to its best variant with the same headers, and
every relative url is resolved against the url that answered, the way the page did.

### When the traffic shows nothing

`unpackUrls` reads the page for the tricks the owner listed: escaped JSON (`https:\/\/…`), base64 blobs, packer/obfuscated
configs, and urls glued from two parts in the page script. A url found that way is only used after the host answers it: the
engine fetches it with the page's headers, and a 4xx or a body that is not a playlist drops it. The row then says so
(`the page hid its stream in a base64 blob; the host confirmed it`).

### Downloading

Nothing changes for the transfer itself: the resolved stream carries the headers the page was asked with. HLS goes through
the same playlist-and-key fetch with those headers and then to FFmpeg; a direct file is fetched with those headers. Both
end in the same place: a file on disk, `ffprobe` ok, the row imported.

### What the row says

The row shows one plain sentence, first for the stream and then for the transfer:

| Case | Row text |
| --- | --- |
| HLS | `found hls playlist, 1080p, 214 segments` (the height from the master, the segment count from the media playlist); a live one says `found live hls playlist, 1080p` |
| DASH | `found dash manifest, 24 min` (the length the manifest declares) |
| Direct file | `found direct mp4, 812 MB` (the size the host declared or the bytes seen) |
| Segments only | no stream sentence: a bare segment cannot be downloaded, so the row reports the miss |
| Miss | `generic engine: the page made 37 request(s) (1 document, 12 script, 9 fetch, 15 media), and no playlist or video file was among them` |

The miss sentence is joined with the usual `This usually means the player needs a click, the link is dead, or the cloud IP is
blocked.` so a failed row always says how many requests ran, of which types, and that no playlist or file was among them.

### Proven on fixtures, with no adapter for the host

`scripts/fixtures/host-server.mjs` serves four pages and no adapter matches `127.0.0.1`, so each case here is the engine
alone. `src/server/webdl/generic.live.test.ts` runs them with `WEB_DL_LIVE=1` in a real browser:

| Fixture | Page | Measured row text |
| --- | --- | --- |
| `/gen/hls/hls1` | the video element is empty; page code fetches master, variant and every segment | `found hls playlist, 720p, 2 segments` |
| `/gen/blob/blob1` | the page builds a blob url for the player and fetches the segments itself | `found hls playlist, 720p, 2 segments` |
| `/gen/parts/parts1` | the file url is glued from two parts (`'/medi' + 'a/'`) in the page script | `found direct mp4, 8.0 MB` |
| `/gen/none/none1` | text and one JSON call, no video at all | `generic engine: the page made 2 request(s) (1 document, 1 fetch), and no playlist or video file was among them. This usually means the player needs a click, the link is dead, or the cloud IP is blocked.` |

Two rows were taken all the way: the direct file imports (`imported · found direct mp4, 8.0 MB`). The HLS row fetches the
playlist and every segment with the page's headers and joins them in playlist order (`found hls playlist, 720p, 2
segments`); its last step is FFmpeg's remux, and the static FFmpeg build in this sandbox crashes on any MPEG-TS input (a
fresh `testsrc` mux segfaults `ffprobe` too), so that row can only reach `imported` on a machine whose FFmpeg reads `.ts`.
That is a sandbox limit, not the engine: the same code path is the one that already imports HLS rows on the owner's box.

`src/server/webdl/generic.test.ts` holds the rest without a browser: the ranking order, the content-type fallback, the
tiny-file guard, the header replay, escaped/base64/packer/glued unpacking, the "only after the host confirms it" rule, the
master-to-variant step, and both miss sentences.

## Research: how Java-based YouTube / CDN extractors work

NewPipe (Java, Android) and the Java ports of yt-dlp (for example `youtube-dl-java`, `yt-dlp-java` wrappers, and
NewPipeExtractor, which the other clients use) solve a harder problem than we have. YouTube has no plain file URL. The
extractor has to build one.

The usual chain:

1. **Fetch the watch page.** `GET https://www.youtube.com/watch?v=…` with a normal browser User-Agent. In Java that is
   OkHttp or the platform HTTP client. The answer is HTML with a large JSON blob (`ytInitialPlayerResponse`) and, in
   some cases, only a stub that needs a second request.
2. **Read the player JavaScript.** The page names a `base.js` (the player). The extractor downloads it and finds the
   functions that build the stream URLs. NewPipeExtractor caches this "JavaScript player" per player version, because
   parsing it is expensive.
3. **Apply the signature transform (`sig`) and the `n`-parameter transform.** YouTube gives some formats a `signatureCipher`
   instead of a URL. The cipher has `s` (an encrypted signature) and `sp` (the parameter name). The player JS holds a
   small program: a list of operations such as `reverse`, `splice`, `swap`, and a lookup into a big constant string. A
   Java interpreter runs those operations on `s`, then the URL gets `?sig=<result>`. In parallel, the `n` parameter in
   the URL must be transformed by a second function from the same JS; without it YouTube throttles the request to a few
   hundred kilobytes per second. yt-dlp and NewPipe re-implement a JavaScript interpreter (`jsi` in yt-dlp,
   Rhino/Nashorn-style evaluation in some Java ports) to run that code, and they have to fix it whenever YouTube changes
   `base.js`.
4. **Request the manifest from the CDN.** With the signed URL the extractor calls `player` / `get_video_info` or reads the
   formats from the player response, then picks a format. For DASH it reads the `.mpd`; for HLS the `.m3u8`. The CDN
   (`googlevideo.com`) checks the signature, the expiry and the client identity (`c`/`cpn`/`range` parameters), not a
   cookie.
5. **Download.** NewPipe downloads with range requests and a parallel segment strategy; yt-dlp delegates to FFmpeg for
   HLS/DASH.

### What is worth reusing here

- **The layered design.** Page → player data → resolved manifest → download. Rift already follows it: capture the page,
  let the adapter pick, then FFmpeg. The adapters are the "extractor" layer.
- **Per-host, versioned knowledge.** NewPipeExtractor's rule "one extractor per service, with a version check and a clear
  error when the service changes" is the same rule as `HostAdapter.pick` plus the "host changed its player" message.
- **A small expression evaluator instead of `eval`.** yt-dlp's `jsinterp` shows that a tiny interpreter for the few
  operations a player uses is safer and more testable than running page code. `evalConcat` in `hosts/streamtape.ts` is
  that idea at a much smaller scale (string literals, `+`, `substring`, `slice`). Extending it, rather than adding
  `eval`, is the right direction if another host needs computed URLs.
- **Saved fixtures.** The yt-dlp test suite keeps player JS and pages as files and runs the extractors offline. That is
  exactly the `fixtures/` + `hosts.test.ts` pattern here.
- **Signing/expiry awareness.** CDN URLs expire. Rift keeps the page URL in `Download.magnet` so a paused job can be
  resolved again; that is the same reason yt-dlp re-extracts before a resume.

### What is not worth reusing

- **The JavaScript interpreter for signature / `n` transforms.** It exists only because YouTube obfuscates its own URLs.
  Voe, Streamtape and Dood do not. Carrying a JS engine (GraalJS, Rhino, Node `vm`) into Rift would add a large
  dependency, a sandbox problem and constant breakage for no gain here.
- **Parallel segment downloading with range requests.** FFmpeg already reads HLS/DASH efficiently and copies without a
  re-encode. A second downloader would duplicate the progress, pause and import logic.
- **`get_video_info` / client-identity spoofing (Android, iOS, TV clients).** It is specific to YouTube's API. Our hosts
  use cookies and `Referer`, which the browser capture already gives us.
- **NewPipe's Android stack (OkHttp, MediaStore, notifications).** None of it fits a Next.js server.
- **Paid CAPTCHA solvers.** They are the common shortcut in YouTube downloaders. They cost money, send page data to a
  third party, and are out of scope here.

The short version: take the structure (extractor per host, saved fixtures, small safe evaluator, re-resolve on resume),
leave the YouTube-specific machinery behind.

## A press that lands and does nothing (2026-12-13)

The owner reported the next real run: the pointer reached the right place and the box still stayed unchecked. So the aim
was not the problem any more; the press was. The challenge path now reads the result of every press, and changes the next
press instead of repeating one the page refused.

- **Read-back after every press**: the checkbox's own `checked` state and whether a Turnstile token appeared (the hidden
  `input[name=cf-turnstile-response]`, in the page and in the challenge frames). The row starts with it:
  `clicked 3 times, checkbox still unchecked, no token`, or `clicked 3 times, the box is ticked and the token appeared`.
- **Escalation, one step per press**, in the order a person tries them:
  `plain` → `off-centre` (2–3 px inside the box) → `space` (focus the box, press Space) → `enter` (focus, press Enter) →
  `hold` (120–200 ms down) → `frame` (the click through the box's own frame). A press that leaves the box unchecked moves
  to the next step; a ticked box or a token resets it. The row names the step that won: `after focus on the box and the
  Space key`.
- **Never a metronome**: 5 s base, jittered between 0.75× and 1.4×, with a floor of 3.2 s, and every interval still ends
  in a real press.
- The aim picture per attempt stays (`perf/webdl-<stamp>-challenge/attempt-N.png`, taken before the press), with the aim,
  the pointer the page reported and what the page says is under it.
- A live fixture proves the order: `scripts/fixtures/host-server.mjs` gate `stubborn` draws a tick box in a cross-origin
  frame that ignores a plain and an off-centre press and ticks only on a Space press or a held press.

Measured on that fixture: press 1 `clicked 1 time, checkbox still unchecked, no token`; press 2 the same
`after a click 2 to 3 px off the centre inside the box`; press 3 `clicked 3 times, the box is ticked, after focus on the box
and the Space key`; the run then ended `solved, click, JSON 200` in 31 s.
