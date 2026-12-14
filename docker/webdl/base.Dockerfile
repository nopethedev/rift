# The heavy half of the video-host image: everything the two browsers need to run, and nothing of Rift itself.
#
# Two browsers live here:
#   - Camoufox (patched Firefox), which opens the page, records the media request and renders the live frames;
#   - Google Chrome, which the EzSolver service drives through `nodriver` to get a Cloudflare Turnstile token. Rift no
#     longer solves Turnstile itself: the token comes from that service (scripts/ezsolver/, MIT).
#
# Why this file exists
# --------------------
# The Camoufox browser build is about 2.4 GB unpacked, Chrome is about 460 MB installed, and the Python, GTK, ALSA, NSS
# and Xvfb packages add more. When
# that sat in the same image as the code, every small commit changed a layer near the top and a patch pull fetched the
# whole thing again (about 3 GB). Now the heavy part is this one image, tagged by version, and
# `docker/webdl/Dockerfile` starts FROM that tag. A normal commit only changes the thin top layer.
#
# Build and push by hand (CI does the same in .github/workflows/webdl-base.yml):
#
#   docker build -f docker/webdl/base.Dockerfile --build-arg BASE_VERSION=3 -t ghcr.io/nopethedev/rift-webdl-base:3 .
#   docker push ghcr.io/nopethedev/rift-webdl-base:3
#
# The tag is the contract: `docker/webdl/Dockerfile` starts FROM `ghcr.io/nopethedev/rift-webdl-base:${BASE_VERSION}`.
# Bump BASE_VERSION when, and only when, one of these changes:
#   - a package in the apt list below,
#   - `camoufox[geoip]` (pip) or the browser build its `fetch` downloads,
#   - `nodriver` (pip, pinned) or `google-chrome-stable` (apt: the repository moves on its own, so a rebuild is a new
#     Chrome and a new base tag),
#   - the NopeCHA .xpi below,
#   - this file itself.
# A normal commit changes none of them, so it never rebuilds or re-pulls this image.
#
# Version 3 is the first base with Chrome and `nodriver` in it (the Turnstile token service). Version 2 had Camoufox only.
#
# Sizes: this image is the big one. See what it really is with
#
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl-base:3
#   time docker pull ghcr.io/nopethedev/rift-webdl-base:3
#
# The second command is the honest one for a patch: after a code commit, pulling `rift-webdl:<sha>` fetches only the
# layers above this base, and `docker history` shows them.
# syntax=docker/dockerfile:1
ARG BASE_VERSION=3
FROM node:22-bookworm-slim
ARG BASE_VERSION=3
LABEL org.opencontainers.image.source="https://github.com/nopethedev/rift" \
      org.opencontainers.image.title="rift-webdl-base" \
      org.opencontainers.image.description="Rift video-host base: python, Camoufox with its browser build, Google Chrome with nodriver (the Turnstile token service), ffmpeg, Xvfb, xdotool, the NopeCHA addon" \
      org.opencontainers.image.version="$BASE_VERSION" \
      org.opencontainers.image.licenses="MIT"
ENV NEXT_TELEMETRY_DISABLED=1 \
    DEBIAN_FRONTEND=noninteractive \
    # Camoufox keeps its browser build here; XDG_CACHE_HOME is what its path manager reads.
    XDG_CACHE_HOME=/opt/camoufox-cache \
    # The EzSolver service drives this Chrome (scripts/ezsolver/solver.py reads CHROME_PATH first).
    CHROME_PATH=/usr/bin/google-chrome-stable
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
      # `xdotool` moves the real X pointer and presses the real button: the last press escalation needs it, and without it
      # that step silently fell back to the page's own synthetic click and the owner saw the box stay unchecked.
      # `x11-utils` (`xwininfo`, `xprop`) is the way to check a window's real position when the press mislands.
      xdotool x11-utils \
      fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 # yt-dlp (Rift Music on-demand engine A). Extractors age quickly: rebuild this base (or pull a newer tag) to update.
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp

# Google Chrome: the EzSolver service drives a real Chrome, not Camoufox, to get a Turnstile token. It sits in this base
# for the same reason Camoufox does: it is large and it rarely moves.
#
# Chrome is a .deb from Google's own repository: 152 024 517 bytes downloaded, 467 797 KB installed (about 460 MB), read
# from `dists/stable/main/binary-amd64/Packages`. The image grows by that plus its libraries (fonts-liberation, xz-utils,
# libu2f-udev, libvulkan1, libxss1); measure it with `docker image inspect` below, never a guess.
#
# The repository has amd64 only, and this base is built for linux/amd64 only (see .github/workflows/webdl-base.yml).
RUN apt-get update \
 && apt-get install -y --no-install-recommends gnupg \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
 && chmod 0644 /etc/apt/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      google-chrome-stable fonts-liberation xz-utils libu2f-udev libvulkan1 libxss1 \
 && google-chrome-stable --version \
 && rm -rf /var/lib/apt/lists/*

# Python + Camoufox, with the browser build baked in (about 2.4 GB unpacked, so the fetch is done here and not on the
# first download). No runtime download, no writable cache needed for the browser itself.
# `nodriver` is pinned: it is the library EzSolver's service talks to Chrome with, and a version that moved on its own
# would make a published image unreproducible. The build prints what it installed.
# `camoufox fetch` asks api.github.com for the browser release, and GitHub rate-limits anonymous callers to 60 requests
# an hour per IP (a CI runner's IP is shared, so this 403s often). A token from `--secret id=github_token` raises the
# limit; the secret is readable only inside this step and never lands in the image.
RUN --mount=type=secret,id=github_token,required=false \
    export GITHUB_TOKEN="$(cat /run/secrets/github_token 2>/dev/null || true)" \
 && python3 -m venv /opt/camoufox \
 && /opt/camoufox/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/camoufox/bin/pip install --no-cache-dir "camoufox[geoip]" \
 && /opt/camoufox/bin/python -m camoufox fetch \
 && /opt/camoufox/bin/pip install --no-cache-dir "nodriver==0.50.99" \
 && /opt/camoufox/bin/python -c "import camoufox; print('camoufox package:', camoufox.__version__)" \
 && /opt/camoufox/bin/python -c "import nodriver, importlib.metadata as m; print('nodriver:', m.version('nodriver'))"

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

# The folders the app mounts or writes at run time, so the top image does not have to create them on every commit.
# Xvfb writes its socket in /tmp/.X11-unix; the folder must exist and be writable by the app user.
RUN mkdir -p /app /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models \
 && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
 # The EzSolver service runs as the app user and keeps its Chrome profile here, so the folder must exist and be writable.
 && mkdir -p /tmp/ts_profile \
 && chown -R node:node /opt/camoufox /opt/camoufox-cache /opt/camoufox-addons /app /media /transcode /tmp/ts_profile \
 && /opt/camoufox/bin/python -c "import importlib.metadata as m; print('base image', '$BASE_VERSION', '- camoufox', m.version('camoufox'), '- nodriver', m.version('nodriver'))" \
 && google-chrome-stable --version

WORKDIR /app
