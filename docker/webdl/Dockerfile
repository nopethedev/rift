# Rift with the video-host downloader (Camoufox sidecar).
#
# Rift itself needs no Python and no GTK. Only the host downloader does: it drives a patched Firefox (Camoufox) through a
# Python sidecar, and that browser needs the GTK/ALSA/NSS stack. The sidecar is a child process of the app, so both live
# in this one image. If you do not need host downloads, use the normal Dockerfile: it is smaller and needs none of this.
#
#   docker build -f docker/webdl/Dockerfile -t rift-webdl .
#   docker run -p 3000:3000 -p 4100:4100 -v rift-data:/app/data -v rift-media:/media rift-webdl
#
# See docs/DOWNLOADER.md.
# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS base
LABEL org.opencontainers.image.source="https://github.com/nopethedev/rift" \
      org.opencontainers.image.description="Rift with the Camoufox video-host downloader" \
      org.opencontainers.image.licenses="MIT"
ENV NEXT_TELEMETRY_DISABLED=1 \
    DEBIAN_FRONTEND=noninteractive \
    # Camoufox keeps its browser build here; XDG_CACHE_HOME is what its path manager reads.
    XDG_CACHE_HOME=/opt/camoufox-cache
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates openssl tini curl \
      python3 python3-venv python3-pip make g++ \
      # Firefox / Camoufox system libraries
      libgtk-3-0 libasound2 libdbus-glib-1-2 libx11-xcb1 libxt6 libxrandr2 libgbm1 \
      libnss3 libnspr4 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxcursor1 \
      libxi6 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libxcb1 libpango-1.0-0 \
      libcairo2 libgdk-pixbuf-2.0-0 libglib2.0-0 libfontconfig1 libfreetype6 libdbus-1-3 \
      # A virtual display for headed mode (WEB_DL_HEADLESS=false) plus the X client libraries Firefox draws with.
      # No desktop, no window manager: Xvfb only.
      xvfb libxcb-shm0 libxcb-render0 libxcb-glx0 libxrender1 libxtst6 libxext6 \
      fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 # yt-dlp (Rift Music on-demand engine A). Extractors age quickly: rebuild/pull to update.
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp
WORKDIR /app

# Python + Camoufox, with the browser build baked into the image (about 2.4 GB unpacked, so the fetch is done here and not
# on the first download). No runtime download, no writable cache needed for the browser itself.
FROM base AS camoufox
# `camoufox fetch` asks api.github.com for the browser release, and GitHub rate-limits anonymous callers to 60 requests
# an hour per IP (a CI runner's IP is shared, so this 403s often). A token from `--secret id=github_token` raises the
# limit; the secret is readable only inside this step and never lands in the image.
RUN --mount=type=secret,id=github_token,required=false \
    export GITHUB_TOKEN="$(cat /run/secrets/github_token 2>/dev/null || true)" \
 && python3 -m venv /opt/camoufox \
 && /opt/camoufox/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/camoufox/bin/pip install --no-cache-dir "camoufox[geoip]" \
 && /opt/camoufox/bin/python -m camoufox fetch \
 && /opt/camoufox/bin/python -c "import camoufox; print('camoufox package:', camoufox.__version__)"

# NopeCHA: CAPTCHA Solver (Mozilla-signed 0.6.1, addons.mozilla.org "noptcha"). Camoufox takes an EXTRACTED addon
# folder, not an .xpi, so the signed file is unzipped here and the manifest is checked. The key is NOT baked in: it comes
# from NOPECHA_KEY at run time (docs/DOWNLOADER.md). A failed download fails the build instead of shipping a browser that
# silently cannot solve a challenge.
ARG NOPECHA_XPI_URL="https://addons.mozilla.org/firefox/downloads/file/4846234/noptcha-0.6.1.xpi"
RUN set -eu; \
    if ! curl -fsSL --retry 3 --retry-delay 2 --max-time 180 "$NOPECHA_XPI_URL" -o /tmp/noptcha.xpi; then \
      echo "ERROR: could not download the NopeCHA addon from $NOPECHA_XPI_URL (offline build or the file moved)" >&2; \
      exit 1; \
    fi; \
    python3 -c "import zipfile; zipfile.ZipFile('/tmp/noptcha.xpi').extractall('/opt/camoufox-addons/noptcha')"; \
    if [ ! -f /opt/camoufox-addons/noptcha/manifest.json ]; then \
      echo "ERROR: the NopeCHA archive has no manifest.json at its root; Camoufox would load nothing" >&2; \
      exit 1; \
    fi; \
    rm -f /tmp/noptcha.xpi; \
    python3 -c "import json; print('noptcha addon:', json.load(open('/opt/camoufox-addons/noptcha/manifest.json'))['version'])"

FROM base AS deps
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
ENV NODE_ENV=production \
    DATA_DIR=/app/data \
    MEDIA_DIR=/media \
    TRANSCODE_DIR=/transcode \
    XDG_CACHE_HOME=/opt/camoufox-cache \
    CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
    CAMOUFOX_SCRIPT=/app/scripts/camoufox/capture.py \
    CAMOUFOX_ADDONS=/opt/camoufox-addons/noptcha \
    WEB_DL_HEADLESS=true \
    WEB_DL_ENGINE=on
ENV WHISPER_MODEL_DIR=/opt/whisper-models \
    WHISPER_CACHE_DIR=/whisper-models
COPY --from=camoufox /opt/camoufox /opt/camoufox
COPY --from=camoufox /opt/camoufox-cache /opt/camoufox-cache
COPY --from=camoufox /opt/camoufox-addons /opt/camoufox-addons
COPY docker/webdl/entrypoint.sh /usr/local/bin/rift-webdl-entrypoint
RUN mkdir -p /app/data /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models \
 # Xvfb writes its socket here; the folder must exist and be writable by the app user.
 && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
 && chmod 0755 /usr/local/bin/rift-webdl-entrypoint \
 && (node scripts/fetch-whisper-model.mjs Xenova/whisper-tiny /opt/whisper-models || echo "Whisper model not baked in (offline build?): it is downloaded on first use") \
 && chown -R node:node /app /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models /opt/camoufox /opt/camoufox-cache /opt/camoufox-addons
USER node
EXPOSE 3000 4100
# -g: a stop signal goes to the app and to Xvfb; the entrypoint starts Xvfb only when WEB_DL_HEADLESS=false.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/rift-webdl-entrypoint"]
# web: `npm start` (applies DB migrations, then next start) | worker: `npm run start:worker`
CMD ["npm", "start"]
