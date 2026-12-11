# Video-host downloader

This document explains the downloader for file hosts (Voe, Streamtape, DoodStream). It opens the host page in a real
browser, gets past the JavaScript / Cloudflare check, records the video stream the player asks for, and hands that stream
to the normal Rift download manager. The file then goes through the same library import as a torrent: TMDB match,
subtitles, scan.

The downloader is **admin only** and **optional**. Rift builds and runs without it. Without the Python sidecar the
wizard shows "engine not installed" and every other feature works.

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

The Docker image in this repo does **not** include Python or Camoufox. If you want host downloads in Docker, build a
derived image that installs them and sets `CAMOUFOX_PYTHON`, or run the app on a host that has them.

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
| `WEB_DL_HEADLESS` | `true` | `false` shows the browser window (local debugging only). |
| `WEB_DL_HUMANIZE` | `true` | Human-like mouse/scroll before the challenge click. |
| `WEB_DL_TIMEOUT_MS` | `90000` | Budget for one page: load, challenge, first media request. |
| `WEB_DL_MAX_JOBS` | `1` | Parallel host downloads. Each job uses one browser and one FFmpeg. |
| `WEB_DL_LOCALE` | `en-US` | Browser locale. |
| `WEB_DL_PROXY` | empty | Proxy for the browser, e.g. a residential IP when the host blocks datacenter ranges. |
| `WEB_DL_FIXTURE` | empty | Replay one saved capture JSON instead of a browser (tests, debugging). |
| `FFMPEG_PATH` | `ffmpeg` | FFmpeg binary used to copy the stream. |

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
   - `matches` and `pageUrl` handle the domains and the watch-URL shape.
   - `pick` looks in `ctx.requests` first (newest successful media request wins), then in `ctx.html` (many hosts put the
     file URL in a script tag). Build the headers with `replayHeaders(request, ctx)` so `Referer`, `Origin` and
     `User-Agent` match the page, and add `Cookie` from `ctx.cookies`.
   - If the page needs a click before the player starts, list the labels in `clickText`.
   - Push one short `notes` line for each decision; the admin shows them.
2. Add it to `adapters` in `src/server/webdl/hosts/index.ts`. Order is the order of value.
3. Add a fixture in `src/server/webdl/fixtures/index.ts` and a case in `src/server/webdl/hosts.test.ts`.
4. Run `npx vitest run src/server/webdl` and `npx tsx scripts/webdl-resolve.ts <real page> --probe`.

## The three hosts

**Voe** (`voe.sx`, `.to`, `.cx`, `.lol`, `.si`). The player page carries an obfuscated `source` value. The adapter runs
the same chain as the yt-dlp plugin: ROT13 → remove the junk pairs `@$ ^^ ~@ %? *~ !! #&` → Base64 → shift every code
point by −3 → reverse the string → Base64 → JSON with `source` / `direct_access_url`. The result is an HLS master.

**Streamtape** (`streamtape.com`, `.net`, `.to`, `.xyz`, `.site`). `/e/<id>` is rewritten to `/v/<id>`. The page builds
the file link at runtime from string parts, e.g. `('//cloud…&token=…').substring(3)`. The adapter has a small evaluator
for that expression: string literals, `+`, `.substring` and `.slice`. It never uses `eval`. Then it prefers the MP4 the
player actually requested, because that URL is already proven to work.

**DoodStream** (`dood.to`, `.stream`, `.watch`, `.so`, `.sh`, `.ws`). `/d/` is rewritten to `/e/`. The adapter reads the
`pass_md5` handshake and builds `<host>/<token>?token=<pass>&expiry=…`. The CDN URL has no file extension, so it is
classified by the response `content-type` of the request the player made.

## Rift integration

- `GET /api/admin/downloads/host` returns the adapter list and the engine status.
- `POST /api/admin/downloads/host` with `{action:"resolve", url}` captures and resolves. With
  `{action:"start", resolutionId | url, name, tmdbId, mediaType, season}` it starts the FFmpeg copy.
- `PATCH /api/admin/downloads/[id]` and `DELETE` on the same URL handle `web:` rows in `webdl/manager.ts` (pause, resume,
  import, delete). Torrent rows go to the torrent manager as before.
- `Download` rows use `infoHash = "web:" + sha1(streamUrl)` (the column is unique and non-null) and
  `magnet = "webdl:<pageUrl>"`, so a paused job can be resolved again.
- The wizard (`src/app/admin/media/new/wizard.tsx`) has a fourth source, "From a video host": page URL, optional TV
  season/episode, resolve card with variants and notes, then start. It uses the same TMDB search step as the other
  sources.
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

- Proven: the URL/header extraction and the adapter matching, with 33 unit tests against saved fixtures
  (`npx vitest run src/server/webdl` → 3 files, 33 passed); the resolve pipeline (master → best variant, duration, live
  detection); `npx tsc --noEmit` clean; `npm run build` exit 0; the full suite `npm test` → 30 files passed, 2 skipped,
  303 tests passed, 8 skipped (with FFmpeg on `PATH`; without it the music tests that spawn FFmpeg fail, as before this
  change).
- Proven with the fixture path: `scripts/webdl-resolve.ts` on a saved capture returned `hls` for Voe (master URL and
  replay headers), `mp4` for Streamtape (the CDN file) and `mp4` for Dood (the tokenised CDN link), with the referer,
  origin, user agent and cookies it would replay.
- Not proven in this environment: a live end-to-end run against a real host. The cloud sandbox has no GTK 3, so the
  Camoufox browser cannot start. The command above returns: `Camoufox exited with code 1: BrowserType.launch: Failed to
  launch the browser process. libgtk-3.so.0: cannot open shared object file` and there is no root to install it. No bytes
  from Voe, Streamtape or Dood were seen here.
- Also not proven: that the challenge click works on a real Turnstile; that these hosts accept a datacenter IP at all;
  that FFmpeg finishes a full file from each host. On a normal Linux host with GTK 3 the `--probe` command above is the
  first thing to run.

## Stubs and approximations

- The challenge logic is heuristic: known Cloudflare selectors and texts, one click on the Turnstile frame or on the
  centre of the challenge stage, then wait. There is no CAPTCHA solver and no paid service. A hard challenge ends as
  `challenge: unsolved`.
- The Voe payload chain and the Streamtape expression evaluator follow the current yt-dlp extractors. If a host changes
  its player, the adapter must change too; the error message says "the host changed its player, the link is dead, or the
  cloud IP is blocked".
- The Dood `pass_md5` handshake is built from the page, not from a signed API.
- HLS is downloaded as one FFmpeg `-c copy` run, not segment by segment. There is no resume of a partial file: pause
  stops FFmpeg and resume starts again from the beginning.
- Only one job runs by default (`WEB_DL_MAX_JOBS=1`). A job holds one browser and one FFmpeg.
- No tests run a browser. The fixtures are hand-written, not recorded from a live session.
- The editor's live preview of the stream in the browser is not built; the file is downloaded, then played from the
  library.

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
