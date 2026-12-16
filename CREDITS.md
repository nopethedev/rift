# Credits

Rift is built on other people's work. Some of it ships inside Rift, so it gets
named here. Each line says what Rift uses the project for, who wrote it, and its
licence. The same list is in the `## Credits` section of [README.md](README.md).

| Project | Author / org | Licence | What Rift uses it for |
| --- | --- | --- | --- |
| [voE-dl](https://github.com/p4ul17/voe-dl) | p4ul17 | GPL-3.0 | The VoE extractor: the video-host image builds it from a pinned commit and Rift runs `python -m voe_dl` to resolve a VoE link and fetch the file. |
| [EzSolver](https://github.com/ismoiloffS/EzSolver) | ismoiloff | MIT | The Cloudflare Turnstile solver: a real Chrome over `nodriver` answers a token for a sitekey. Vendored at `scripts/ezsolver/` from commit `5eefb00`, with its licence in `scripts/ezsolver/LICENSE`; see `scripts/ezsolver/VENDORED.md`. |
| [cfsolve](https://github.com/chris124567/cfsolve) | Christopher Tarry (chris124567) | MIT | The Rust Cloudflare solver: the video-host image builds the `challenge` CLI from pinned commit `044267b` and installs it as `/usr/local/bin/cfsolve`. Rift runs it for a 403 challenge on the source `/l` call to get `cf_clearance` (or a Turnstile token), with the browser + EzSolver path as fallback. Its licence ships at `/opt/cfsolve/LICENSE`; the vendored crates under `vendor/` keep their own licences (MIT/Apache-2.0, BoringSSL's licence included). |
| [Camoufox](https://camoufox.com/python) | daijro | MPL-2.0 | The patched Firefox that opens the video-host and source pages (fingerprint, humanized pointer, frames). |
| [nodriver](https://github.com/UltrafunkAmsterdam/nodriver) | UltrafunkAmsterdam | AGPL-3.0 | The Chrome driver EzSolver drives to get a token. Pinned in `docker/webdl/base.Dockerfile`. |
| [Next.js](https://github.com/vercel/next.js) | Vercel | MIT | The app: pages, routes and the API. |
| [React](https://github.com/react/react) | Meta and the React contributors | MIT | The interface. |
| [Prisma](https://github.com/prisma/orm) | Prisma | Apache-2.0 | The database client, the schema and the migrations (SQLite, PostgreSQL, MySQL/MariaDB). |
| [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) | Tailwind Labs | MIT | The styles. |
| [WebTorrent](https://github.com/webtorrent/webtorrent) | WebTorrent | MIT | Torrent downloads and the on-demand stream that plays from a partial file. |
| [Mediabunny](https://github.com/Vanilagy/mediabunny) | Vanilagy | MPL-2.0 | In-browser remux and the Dolby Digital / Digital Plus audio conversion to AAC or Opus. |
| [hls.js](https://github.com/video-dev/hls.js) | video-dev | Apache-2.0 | HLS playback in the browser for the FFmpeg worker's output. |
| [FFmpeg](https://ffmpeg.org) | FFmpeg team | LGPL-2.1-or-later | Transcoding, HLS packaging and audio conversion, driven through [fluent-ffmpeg](https://github.com/fluent-ffmpeg/node-fluent-ffmpeg) (MIT) by its author, the fluent-ffmpeg contributors. |
| [torrent-search-api](https://github.com/JimmyLaurent/torrent-search-api) | JimmyLaurent | MIT | The indexer search behind Search & torrent. |
| [TMDB](https://www.themoviedb.org) API | TMDB | Service terms, no open-source licence | Film and TV metadata, posters and trailers. This product uses the TMDB API but is not endorsed or certified by TMDB. |
| [OpenSubtitles.com](https://www.opensubtitles.com) REST API | OpenSubtitles | Service terms, no open-source licence | Subtitle search and download. |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | yt-dlp | Unlicense | The on-demand music engine (and its search). |
| [Lavalink](https://github.com/lavalink-devs/Lavalink) | lavalink-devs | MIT | The other music engine, as a node Rift talks to. |
| [youtube-source](https://github.com/lavalink-devs/youtube-source) | lavalink-devs | MIT | The YouTube source plugin Rift writes into the bundled Lavalink's config. |
| [LavaSrc](https://github.com/topi314/LavaSrc) | topi314 | Apache-2.0 | The lyrics-capable source plugin for the bundled Lavalink (account-free sources only). |
| [LavaLyrics](https://github.com/topi314/LavaLyrics) | topi314 | Apache-2.0 | Time-synced lyrics in the music player. |
| [Transformers.js](https://github.com/huggingface/transformers.js) | Hugging Face | Apache-2.0 | Runs Whisper on the worker's CPU, through ONNX Runtime. |
| [Whisper](https://github.com/openai/whisper) models | OpenAI | MIT | The speech model that writes subtitles when a title has none. |

## Licence notes for redistribution

- **voe-dl is GPL-3.0.** If you redistribute the video-host image, the GPL-3.0
  notice that comes with voe-dl goes with it.
- **EzSolver is MIT.** Its licence ships in `scripts/ezsolver/LICENSE` and goes
  with any copy of Rift.
- **cfsolve is MIT.** The video-host image copies its licence to
  `/opt/cfsolve/LICENSE` (with the commit in `/opt/cfsolve/COMMIT`); the source
  is public at the link above.
- **nodriver is AGPL-3.0** and runs as part of the EzSolver service in the
  video-host image. Its source is public at the link above.

Thank you to every author above, and to the contributors who keep these projects
working as the sites and formats they handle change.
