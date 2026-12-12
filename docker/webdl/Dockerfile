# Rift with the video-host downloader (Camoufox sidecar) — the thin top layer.
#
# Rift itself needs no Python and no GTK. Only the host downloader does: it drives a patched Firefox (Camoufox) through a
# Python sidecar, and that browser needs the GTK/ALSA/NSS stack. If you do not need host downloads, use the normal
# Dockerfile: it is smaller and needs none of this.
#
#   docker build -f docker/webdl/Dockerfile --build-arg BASE_VERSION=1 -t rift-webdl .
#   docker run -p 3000:3000 -p 4100:4100 -v rift-data:/app/data -v rift-media:/media rift-webdl
#
# This file holds the code and the app build only. Python, Camoufox with its browser build, ffmpeg, Xvfb and the NopeCHA
# addon live in the base image (docker/webdl/base.Dockerfile, workflow .github/workflows/webdl-base.yml). That is the
# point: a normal commit changes this thin top layer, so a patch pull fetches a few hundred MB instead of about 3 GB.
#
# The base tag is pinned on purpose. A base that moved by itself would make every pull unpredictable; bump
# BASE_VERSION here and in the workflow when the base changes (see base.Dockerfile for the rules).
#
# Sizes, after a pull:
#
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl:<sha>      # whole image
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl-base:1     # the part that rarely moves
#   docker history --no-trunc ghcr.io/nopethedev/rift-webdl:<sha> | head               # the layers a patch adds
#
# The last command is the honest one for a patch pull: the layers above the base are what `docker pull` fetches when only
# the code changed.
#
# See docs/DOWNLOADER.md.
# syntax=docker/dockerfile:1
ARG BASE_VERSION=1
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
      org.opencontainers.image.description="Rift with the Camoufox video-host downloader" \
      org.opencontainers.image.licenses="MIT"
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
COPY docker/webdl/entrypoint.sh /usr/local/bin/rift-webdl-entrypoint
# Only the cheap, code-shaped parts of the runtime belong here. The browser, python packages and system libraries come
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
EXPOSE 3000 4100
# -g: a stop signal goes to the app and to Xvfb; the entrypoint starts Xvfb only when WEB_DL_HEADLESS=false.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/rift-webdl-entrypoint"]
# web: `npm start` (applies DB migrations, then next start) | worker: `npm run start:worker`
CMD ["npm", "start"]
