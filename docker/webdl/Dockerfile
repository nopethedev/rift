# Rift with the video-host downloader (Chromium via Patchright + playwright-captcha) — the thin top layer.
#
# Rift itself needs no Python and no Chromium libraries. Only the host downloader does: it drives Chromium through a
# Python sidecar (scripts/browser/capture.py), using Patchright (a stealth-patched Playwright) first and stock Playwright
# Chromium as the fallback. Cloudflare Turnstile and interstitial challenges are cleared in the page itself by
# playwright-captcha's ClickSolver inside the same page: no separate solver service and no second browser. If you do
# not need host downloads, use the normal Dockerfile: it is smaller and needs none of this.
#
#   docker build -f docker/webdl/Dockerfile --build-arg BASE_VERSION=4 -t rift-webdl .
#   docker run -p 3000:3000 -p 4100:4100 -v rift-data:/app/data -v rift-media:/media rift-webdl
#
# This file holds the code and the app build only. Python, the browser stack (playwright-captcha, Patchright, Playwright
# and both Chromium builds), ffmpeg and Xvfb live in the base image (docker/webdl/base.Dockerfile, workflow
# .github/workflows/webdl-base.yml). That is the point: a normal commit changes this thin top layer, so a patch pull
# fetches a few hundred MB instead of the whole several-GB base.
#
# The base tag is pinned on purpose. A base that moved by itself would make every pull unpredictable; bump
# BASE_VERSION here and in the workflow when the base changes (see base.Dockerfile for the rules).
#
# Sizes, after a pull:
#
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl:<sha>      # whole image
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl-base:4     # the part that rarely moves
#   docker history --no-trunc ghcr.io/nopethedev/rift-webdl:<sha> | head               # the layers a patch adds
#
# The last command is the honest one for a patch pull: the layers above the base are what `docker pull` fetches when only
# the code changed.
#
# See docs/DOWNLOADER.md.
# syntax=docker/dockerfile:1
ARG BASE_VERSION=4

FROM ghcr.io/nopethedev/rift-webdl-base:${BASE_VERSION} AS deps
COPY package.json package-lock.json ./
# The optional speech-to-text dependency ships binaries for every platform plus GPU libraries: keep only what this image
# can use (about 100 MB instead of 750 MB).
RUN npm ci \
 && rm -rf node_modules/onnxruntime-web node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
 && case "$(dpkg --print-architecture)" in amd64) rm -rf node_modules/onnxruntime-node/bin/napi-v6/linux/arm64;; arm64) rm -rf node_modules/onnxruntime-node/bin/napi-v6/linux/x64;; esac \
 && find node_modules/onnxruntime-node/bin -type f \( -name 'libonnxruntime_providers_cuda*' -o -name 'libonnxruntime_providers_tensorrt*' \) -delete 2>/dev/null; true

FROM deps AS build
COPY . .
# DATABASE_URL decides the Prisma provider the client is generated for (sqlite by default).
ARG DATABASE_URL="file:/app/data/rift.db"
ENV DATABASE_URL=$DATABASE_URL
RUN node scripts/db.mjs generate && npm run build

FROM build AS runtime
LABEL org.opencontainers.image.source="https://github.com/nopethedev/rift" \
      org.opencontainers.image.description="Rift with the Chromium (Patchright + playwright-captcha) video-host downloader" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    DATA_DIR=/app/data \
    MEDIA_DIR=/media \
    TRANSCODE_DIR=/transcode \
    # The Python interpreter and capture script the Node sidecar spawns. The base image holds the browser stack here.
    WEB_DL_PYTHON=/opt/webdl/bin/python \
    WEB_DL_SCRIPT=/app/scripts/browser/capture.py \
    WEB_DL_HEADLESS=true \
    WEB_DL_VNC_PORT=6080 \
    WEB_DL_ENGINE=on \
    # The click solver (playwright-captcha ClickSolver) inside the browser. `on` is the default; `off` makes every
    # challenge wait for the owner's saved click or his own click over VNC.
    WEB_DL_SOLVER=on \
    # The catalogue embed page is off: `/l` runs first, with the browser + ClickSolver path. `on` re-enables the embed.
    WEB_DL_SOURCE_EMBED=off
ENV WHISPER_MODEL_DIR=/opt/whisper-models \
    WHISPER_CACHE_DIR=/whisper-models
COPY docker/webdl/entrypoint.sh /usr/local/bin/rift-webdl-entrypoint

# Screen sharing for the headed browser. x11vnc shows the Xvfb display and websockify serves it with noVNC, so the owner
# can open the real browser in his own browser and press a challenge box himself with a real click. The entrypoint starts
# them only when WEB_DL_HEADLESS=false and WEB_DL_VNC_PASSWORD is set; the packages sit here, in the thin layer, because a
# feature the app can live without must not move the base tag.
RUN apt-get update \
 && apt-get install -y --no-install-recommends x11vnc novnc websockify \
 && rm -rf /var/lib/apt/lists/*

# voe-dl (https://github.com/p4ul17/voe-dl): Voe changes its player and breaks frozen copies of its decoder. So this
# image carries no copy of that code: the newest `main` commit is installed here, into the same Python the browser
# sidecar runs, and the commit that was really installed is written to /opt/voe-dl/COMMIT and named by this label.
#
# Reproducible by pin: pass `--build-arg VOE_DL_COMMIT=<full sha>` and the build uses exactly that commit. An empty arg
# means "the newest main commit now": the build resolves it first, then downloads that exact commit, so the code and the
# COMMIT file always agree. CI resolves the sha in a step and passes it, so every published image names its voe-dl.
#
# No network, a moved repository or a failed install STOPS the build. Shipping an old copy silently is the one thing that
# is worse than a red build: the owner would read a Voe failure that the newer copy already fixes.
ARG VOE_DL_COMMIT=""
LABEL org.rift.voe-dl.commit="$VOE_DL_COMMIT" \
      org.rift.voe-dl.source="https://github.com/p4ul17/voe-dl"
RUN set -eu; \
    commit="$VOE_DL_COMMIT"; \
    if [ -z "$commit" ]; then \
      if ! commit=$(node -e 'fetch("https://api.github.com/repos/p4ul17/voe-dl/commits/main",{headers:{accept:"application/vnd.github+json","user-agent":"rift-webdl-build"}}).then((r)=>r.ok?r.json():Promise.reject(new Error("HTTP "+r.status))).then((j)=>{const s=String((j&&j.sha)||"").trim();if(!/^[0-9a-f]{40}$/.test(s))throw new Error("the answer holds no commit sha");process.stdout.write(s)}).catch((e)=>{console.error("ERROR: could not ask GitHub for the voe-dl main commit: "+e.message);process.exit(1)})'); then \
        echo "ERROR: no network for the voe-dl lookup, and VOE_DL_COMMIT was not passed: pass --build-arg VOE_DL_COMMIT=<sha> for an offline build" >&2; \
        exit 1; \
      fi; \
    fi; \
    if ! printf '%s' "$commit" | grep -Eq '^[0-9a-f]{40}$'; then \
      echo "ERROR: VOE_DL_COMMIT is not a full 40-character commit sha: $commit" >&2; \
      exit 1; \
    fi; \
    if ! curl -fsSL --retry 3 --retry-delay 2 --max-time 180 "https://codeload.github.com/p4ul17/voe-dl/tar.gz/$commit" -o /tmp/voe-dl.tar.gz; then \
      echo "ERROR: could not download voe-dl commit $commit (offline build or GitHub is not reachable)" >&2; \
      exit 1; \
    fi; \
    rm -rf /opt/voe-dl/src /tmp/voe-dl-src \
 && mkdir -p /opt/voe-dl/src /tmp/voe-dl-src \
 && tar -xzf /tmp/voe-dl.tar.gz --strip-components=1 -C /opt/voe-dl/src \
 && if [ ! -f /opt/voe-dl/src/pyproject.toml ]; then \
      echo "ERROR: the voe-dl archive at $commit has no pyproject.toml; the repository moved" >&2; \
      exit 1; \
    fi; \
    if ! /opt/webdl/bin/python -m pip install --no-cache-dir /opt/voe-dl/src; then \
      echo "ERROR: could not install voe-dl at $commit into /opt/webdl (no network for its dependencies?)" >&2; \
      exit 1; \
    fi; \
    printf '%s\n' "$commit" > /opt/voe-dl/COMMIT \
 && rm -rf /tmp/voe-dl.tar.gz /tmp/voe-dl-src \
 # The whole package must import, not only install: cli pulls in requests, bs4 and yt-dlp, so a missing dependency stops
 # the build here instead of failing on the first Voe link. (`-h` cannot prove this: voe-dl silences stdout when it is
 # a pipe, and a Docker build is a pipe, so the help text goes nowhere and the exit code stays 0.)
 && if ! /opt/webdl/bin/python -c "import voe_dl.cli, voe_dl.downloader, voe_dl.piping"; then \
      echo "ERROR: voe-dl $commit installed but does not import; a Voe link would fall back with no clue why" >&2; \
      exit 1; \
    fi; \
    chmod -R a+rX /opt/voe-dl \
 && /opt/webdl/bin/python -c "import importlib.metadata as m, pathlib; print('voe-dl', m.version('voe-dl'), 'commit', pathlib.Path('/opt/voe-dl/COMMIT').read_text().strip())"

# Only the cheap, code-shaped parts of the runtime belong here. Chromium, Python packages and system libraries come
# from the base image and are never copied again.
#
# The `chown` lists the folders the app WRITES, never `/app` itself: a chown over `/app` copies every file of
# `node_modules` and `.next` into this layer (it measured 506 MB), and that copy is re-pulled on every patch. The code is
# readable by the app user as it is; only the cache and the data folders need to be writable.
RUN mkdir -p /app/data /app/.next/cache /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models \
 # Xvfb writes its socket here; the folder must exist and be writable by the app user (the base image makes it, this
 # keeps the image correct even when an older base tag is pinned).
 && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
 && chmod 0755 /usr/local/bin/rift-webdl-entrypoint \
 && (node scripts/fetch-whisper-model.mjs Xenova/whisper-tiny /opt/whisper-models || echo "Whisper model not baked in (offline build?): it is downloaded on first use") \
 && chown -R node:node /app/data /app/.next/cache /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models
USER node
EXPOSE 3000 4100 6080
# -g: a stop signal goes to the app and to Xvfb. The entrypoint starts Xvfb and VNC only when WEB_DL_HEADLESS=false
# (and WEB_DL_VNC_PASSWORD is set for VNC). There is no solver service to wait for: the click solver runs in the page.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/rift-webdl-entrypoint"]
# web: `npm start` (applies DB migrations, then next start) | worker: `npm run start:worker`
CMD ["npm", "start"]
