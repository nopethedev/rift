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

## Others

Rift also uses these projects, and thanks their authors: Next.js, Prisma,
Tailwind CSS, Camoufox, Playwright, FFmpeg, yt-dlp, Lavalink, LavaLyrics,
LavaSrc, youtube-source, Whisper (through transformers.js), WebTorrent,
OpenSubtitles and TMDB.
