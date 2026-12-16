# Rift with the video-host downloader (Camoufox sidecar + the Turnstile token service) — the thin top layer.
#
# Rift itself needs no Python and no GTK. Only the host downloader does: it drives a patched Firefox (Camoufox) through a
# Python sidecar, and that browser needs the GTK/ALSA/NSS stack. If you do not need host downloads, use the normal
# Dockerfile: it is smaller and needs none of this.
#
# A Cloudflare Turnstile is no longer solved by our own code. The container also runs the open-source EzSolver service
# (scripts/ezsolver/, MIT), which drives a real Chrome to get a token; Rift puts that token into the page. It listens on
# 127.0.0.1:8191 inside this container and is deliberately NOT published: it has no auth.
#
# The source API's protected `/l` challenge is tried first with cfsolve (https://github.com/chris124567/cfsolve, MIT): the
# Rust `challenge` CLI is built in a throwaway builder stage from a pinned commit, installed as `/usr/local/bin/cfsolve`,
# and gets its Safari profile at `/opt/cfsolve/profiles/`. Its licence and commit ship in `/opt/cfsolve/`. A failure logs
# `cfsolve: failed (...)` and the existing browser + EzSolver path takes over. The catalogue embed path is off by default
# (`WEB_DL_SOURCE_EMBED=on` re-enables it).
#
#   docker build -f docker/webdl/Dockerfile --build-arg BASE_VERSION=3 -t rift-webdl .
#   docker run -p 3000:3000 -p 4100:4100 -v rift-data:/app/data -v rift-media:/media rift-webdl
#
# This file holds the code and the app build only. Python, Camoufox with its browser build, Google Chrome with nodriver,
# ffmpeg, Xvfb and the NopeCHA addon live in the base image (docker/webdl/base.Dockerfile, workflow
# .github/workflows/webdl-base.yml). That is the point: a normal commit changes this thin top layer, so a patch pull
# fetches a few hundred MB instead of about 3.5 GB.
#
# The base tag is pinned on purpose. A base that moved by itself would make every pull unpredictable; bump
# BASE_VERSION here and in the workflow when the base changes (see base.Dockerfile for the rules).
#
# Sizes, after a pull:
#
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl:<sha>      # whole image
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl-base:3     # the part that rarely moves
#   docker history --no-trunc ghcr.io/nopethedev/rift-webdl:<sha> | head               # the layers a patch adds
#
# The last command is the honest one for a patch pull: the layers above the base are what `docker pull` fetches when only
# the code changed.
#
# See docs/DOWNLOADER.md.
# syntax=docker/dockerfile:1
ARG BASE_VERSION=3
# cfsolve (https://github.com/chris124567/cfsolve, MIT) is pinned here. The bin is `challenge`; root's `cfsolve` is
# only the JS deobfuscator. Bump this sha on purpose and update CREDITS.md / docs/DOWNLOADER.md with it.
ARG CFSOLVE_COMMIT=044267b64ebf52c35fd0e8d1779e701b4d8a45cc

# The Rust builder is heavy (Rust, CMake, LLVM/libclang, BoringSSL) and never reaches the runtime image: only the
# compiled binary, its Safari profile and its licence are copied into the thin top layer below.
FROM rust:1.98.0-bookworm AS cfsolve-build
ARG CFSOLVE_COMMIT
ENV CFSOLVE_COMMIT=$CFSOLVE_COMMIT
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends cmake clang libclang-dev git ca-certificates curl golang-go; \
    rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    if [ -z "$CFSOLVE_COMMIT" ] || ! printf '%s' "$CFSOLVE_COMMIT" | grep -Eq '^[0-9a-f]{40}$'; then \
      echo "ERROR: CFSOLVE_COMMIT is not a full 40-character lowercase commit sha: $CFSOLVE_COMMIT" >&2; \
      exit 1; \
    fi; \
    rm -rf /src/cfsolve /out /tmp/cfsolve.tar.gz; \
    mkdir -p /src/cfsolve /out/profiles; \
    if ! curl -fsSL --retry 3 --retry-delay 2 --max-time 300 "https://codeload.github.com/chris124567/cfsolve/tar.gz/$CFSOLVE_COMMIT" -o /tmp/cfsolve.tar.gz; then \
      echo "ERROR: could not download cfsolve commit $CFSOLVE_COMMIT (offline build or GitHub is not reachable)" >&2; \
      exit 1; \
    fi; \
    tar -xzf /tmp/cfsolve.tar.gz --strip-components=1 -C /src/cfsolve; \
    if [ ! -f /src/cfsolve/Cargo.toml ] || [ ! -f /src/cfsolve/profiles/safari-26-ios.json ] \
      || [ ! -f /src/cfsolve/profiles/safari-26-ios/answers.json ] \
      || [ ! -f /src/cfsolve/profiles/safari-26-ios/challenge-page-answers.json ]; then \
      echo "ERROR: cfsolve archive at $CFSOLVE_COMMIT is missing Cargo.toml or the Safari profile files; the repository moved" >&2; \
      exit 1; \
    fi; \
    cd /src/cfsolve; \
    cargo build --release --locked --bin challenge; \
    install -m 755 target/release/challenge /out/cfsolve; \
    install -m 644 profiles/safari-26-ios.json /out/profiles/safari-26-ios.json; \
    cp -R profiles/safari-26-ios /out/profiles/safari-26-ios; \
    install -m 644 LICENSE /out/LICENSE; \
    printf '%s\n' "$CFSOLVE_COMMIT" > /out/COMMIT; \
    /out/cfsolve --help >/dev/null; \
    chmod -R a+rX /out/profiles; \
    rm -rf /tmp/cfsolve.tar.gz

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
ARG CFSOLVE_COMMIT
LABEL org.opencontainers.image.source="https://github.com/nopethedev/rift" \
      org.opencontainers.image.description="Rift with the Camoufox video-host downloader" \
      org.opencontainers.image.licenses="MIT" \
      org.rift.cfsolve.commit="$CFSOLVE_COMMIT" \
      org.rift.cfsolve.source="https://github.com/chris124567/cfsolve"
ENV NODE_ENV=production \
    DATA_DIR=/app/data \
    MEDIA_DIR=/media \
    TRANSCODE_DIR=/transcode \
    XDG_CACHE_HOME=/opt/camoufox-cache \
    CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
    CAMOUFOX_SCRIPT=/app/scripts/camoufox/capture.py \
    CAMOUFOX_ADDONS=/opt/camoufox-addons/noptcha \
    WEB_DL_HEADLESS=true \
    WEB_DL_VNC_PORT=6080 \
    WEB_DL_ENGINE=on \
    # The Turnstile token service (scripts/ezsolver/). `on` is the default; `off` makes every challenge wait for the
    # owner's own click. The port is loopback only: it has no EXPOSE and must never be published (the service has no auth).
    WEB_DL_SOLVER=on \
    # The service listens on this port on the loopback. `EZ_SOLVER_URL` is deliberately NOT set: the client derives it
    # from the port, so changing the port cannot leave the two disagreeing.
    EZ_SOLVER_PORT=8191 \
    EZ_SOLVER_TIMEOUT_S=60 \
    EZ_SOLVER_HEALTH_S=2 \
    EZ_SOLVER_MAX_RESTARTS=3 \
    EZ_SOLVER_READY_S=90 \
    # cfsolve (the Rust Cloudflare solver): the challenge binary, its Safari fingerprint profile and the commit it was
    # built from. The source `/l` call tries it first; `WEB_DL_CFSOLVE=off` (or `WEB_DL_SOLVER=off`) skips it.
    CFSOLVE_BIN=/usr/local/bin/cfsolve \
    CFSOLVE_PROFILE=/opt/cfsolve/profiles/safari-26-ios.json \
    CFSOLVE_COMMIT=$CFSOLVE_COMMIT \
    CFSOLVE_TIMEOUT_S=60 \
    # The catalogue embed page is off: `/l` runs first, with cfsolve and the browser fallback. `on` re-enables the embed.
    WEB_DL_SOURCE_EMBED=off \
    # Chrome runs as the non-root app user inside a container, and its sandbox needs user namespaces that many VPS hosts
    # restrict. The vendored scripts/ezsolver/solver.py carries one local switch for that: EZ_SOLVER_NO_SANDBOX=1 starts
    # Chrome without the sandbox. If that switch is not in the vendored copy the variable is simply ignored and Chrome
    # keeps its sandbox (safe, and it may then refuse to start on a restricted host).
    EZ_SOLVER_NO_SANDBOX=1
ENV WHISPER_MODEL_DIR=/opt/whisper-models \
    WHISPER_CACHE_DIR=/whisper-models
COPY docker/webdl/entrypoint.sh /usr/local/bin/rift-webdl-entrypoint

# cfsolve (MIT): the compiled Rust `challenge` CLI as `/usr/local/bin/cfsolve`, its Safari profile (with the sibling
# answers directory) at `/opt/cfsolve/profiles/`, and the licence + commit that built it. Copied from the builder stage
# only; no Rust toolchain or CMake reaches this image.
COPY --from=cfsolve-build /out/cfsolve /usr/local/bin/cfsolve
COPY --from=cfsolve-build /out/profiles /opt/cfsolve/profiles
COPY --from=cfsolve-build /out/LICENSE /opt/cfsolve/LICENSE
COPY --from=cfsolve-build /out/COMMIT /opt/cfsolve/COMMIT
RUN chmod 0755 /usr/local/bin/cfsolve && chmod -R a+rX /opt/cfsolve

# Screen sharing for the headed browser. x11vnc shows the Xvfb display and websockify serves it with noVNC, so the owner
# can open the real browser in his own browser and press a challenge box himself with a real click. The entrypoint starts
# them only when WEB_DL_HEADLESS=false and WEB_DL_VNC_PASSWORD is set; the packages sit here, in the thin layer, because a
# feature the app can live without must not move the base tag.
RUN apt-get update \
 && apt-get install -y --no-install-recommends x11vnc novnc websockify \
 && rm -rf /var/lib/apt/lists/*

# voe-dl (https://github.com/p4ul17/voe-dl): Voe changes its player and breaks frozen copies of its decoder. So this
# image carries no copy of that code: the newest `main` commit is installed here, into the same Python the Camoufox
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
    if ! /opt/camoufox/bin/python -m pip install --no-cache-dir /opt/voe-dl/src; then \
      echo "ERROR: could not install voe-dl at $commit into /opt/camoufox (no network for its dependencies?)" >&2; \
      exit 1; \
    fi; \
    printf '%s\n' "$commit" > /opt/voe-dl/COMMIT \
 && rm -rf /tmp/voe-dl.tar.gz /tmp/voe-dl-src \
 # The whole package must import, not only install: cli pulls in requests, bs4 and yt-dlp, so a missing dependency stops
 # the build here instead of failing on the first Voe link. (`-h` cannot prove this: voe-dl silences stdout when it is
 # a pipe, and a Docker build is a pipe, so the help text goes nowhere and the exit code stays 0.)
 && if ! /opt/camoufox/bin/python -c "import voe_dl.cli, voe_dl.downloader, voe_dl.piping"; then \
      echo "ERROR: voe-dl $commit installed but does not import; a Voe link would fall back with no clue why" >&2; \
      exit 1; \
    fi; \
    chmod -R a+rX /opt/voe-dl \
 && /opt/camoufox/bin/python -c "import importlib.metadata as m, pathlib; print('voe-dl', m.version('voe-dl'), 'commit', pathlib.Path('/opt/voe-dl/COMMIT').read_text().strip())"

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
EXPOSE 3000 4100 6080
# -g: a stop signal goes to the app, to Xvfb and to the solver supervisor; the entrypoint starts Xvfb only when
# WEB_DL_HEADLESS=false, and waits on the solver's /health before the app (bounded by EZ_SOLVER_READY_S).
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/rift-webdl-entrypoint"]
# web: `npm start` (applies DB migrations, then next start) | worker: `npm run start:worker`
CMD ["npm", "start"]
