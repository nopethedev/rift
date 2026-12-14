# Credits

Rift is built on other people's work. Some of it ships inside Rift, so it gets
named here.

## voe-dl

**[voe-dl](https://github.com/p4ul17/voe-dl)** by [p4ul17](https://github.com/p4ul17) and its
contributors, licensed **GPL-3.0**.

This is the downloader behind Rift's **Voe** (voe.sx) support. The video-host
image (`docker/webdl/`) builds voe-dl from a pinned commit, and Rift drives it to
resolve the page and fetch the file. Without this project, Voe links would not
work at all.

Thank you to p4ul17 and everyone who keeps voe-dl working as the site changes.

If you redistribute the video-host image, the GPL-3.0 licence notice that comes
with voe-dl goes with it.

## EzSolver

**[EzSolver](https://github.com/ismoiloffS/EzSolver)** by
[ismoiloff](https://github.com/ismoiloffS) and its contributors, licensed **MIT**.

This is the Cloudflare Turnstile solver behind Rift's video-host downloader. It
drives a real Google Chrome through `nodriver` and answers a token for a sitekey,
so Rift no longer clicks the tick box itself, and no paid solving API and no
NopeCHA key are used for Turnstile.

The copy ships inside `scripts/ezsolver/` at commit `5eefb00`, with its MIT
licence kept intact in `scripts/ezsolver/LICENSE`. The files Rift added next to
it (`rift_solver.py`, `supervise.py`, `test_solver.py`) are Rift's own. See
`scripts/ezsolver/VENDORED.md` for what is upstream and the one local patch.

If you redistribute Rift, the MIT notice from EzSolver goes with it.

## Others

Rift also uses these projects, and thanks their authors: Next.js, Prisma,
Tailwind CSS, Camoufox, Playwright, FFmpeg, yt-dlp, Lavalink, LavaLyrics,
LavaSrc, youtube-source, Whisper (through transformers.js), WebTorrent,
OpenSubtitles and TMDB.
