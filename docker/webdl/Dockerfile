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
      python3 python3-venv python3-pip \
      # Firefox / Camoufox system libraries
      libgtk-3-0 libasound2 libdbus-glib-1-2 libx11-xcb1 libxt6 libxrandr2 libgbm1 \
      libnss3 libnspr4 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxcursor1 \
      libxi6 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libxcb1 libpango-1.0-0 \
      libcairo2 libgdk-pixbuf-2.0-0 libglib2.0-0 libfontconfig1 libfreetype6 libdbus-1-3 \
      fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 # yt-dlp (Rift Music on-demand engine A). Extractors age quickly: rebuild/pull to update.
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp
WORKDIR /app

# Python + Camoufox, with the browser build baked into the image (about 2.4 GB unpacked, so the fetch is done here and not
# on the first download). No runtime download, no writable cache needed for the browser itself.
FROM base AS camoufox
RUN python3 -m venv /opt/camoufox \
 && /opt/camoufox/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/camoufox/bin/pip install --no-cache-dir "camoufox[geoip]" \
 && /opt/camoufox/bin/python -m camoufox fetch \
 && /opt/camoufox/bin/python -c "import camoufox; print('camoufox package:', camoufox.__version__)"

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
    WEB_DL_HEADLESS=true \
    WEB_DL_ENGINE=on
ENV WHISPER_MODEL_DIR=/opt/whisper-models \
    WHISPER_CACHE_DIR=/whisper-models
COPY --from=camoufox /opt/camoufox /opt/camoufox
COPY --from=camoufox /opt/camoufox-cache /opt/camoufox-cache
RUN mkdir -p /app/data /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models \
 && (node scripts/fetch-whisper-model.mjs Xenova/whisper-tiny /opt/whisper-models || echo "Whisper model not baked in (offline build?): it is downloaded on first use") \
 && chown -R node:node /app /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models /opt/camoufox /opt/camoufox-cache
USER node
EXPOSE 3000 4100
ENTRYPOINT ["/usr/bin/tini", "--"]
# web: `npm start` (applies DB migrations, then next start) | worker: `npm run start:worker`
CMD ["npm", "start"]
