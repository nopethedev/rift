# The heavy half of the video-host image: everything the Chromium browser needs to run, and nothing of Rift itself.
#
# One browser lives here: Chromium driven through Patchright (a stealth-patched Playwright) with stock Playwright
# Chromium as the fallback. Cloudflare Turnstile and interstitial challenges are cleared in the page itself by the
# Python package playwright-captcha (scripts/browser/capture.py, MIT): one browser, no separate solver service and
# no second browser for a token.
#
# Why this file exists
# --------------------
# The Chromium builds (Patchright's and Playwright's), the Python packages and the Chromium/Xvfb system libraries are
# large, and the browser rarely moves. When that sat in the same image as the code, every small commit changed a layer
# near the top and a patch pull fetched the whole thing again (several GB). Now the heavy part is this one image,
# tagged by version, and `docker/webdl/Dockerfile` starts FROM that tag. A normal commit only changes the thin top layer.
#
# Build and push by hand (CI does the same in .github/workflows/webdl-base.yml):
#
#   docker build -f docker/webdl/base.Dockerfile --build-arg BASE_VERSION=4 -t ghcr.io/nopethedev/rift-webdl-base:4 .
#   docker push ghcr.io/nopethedev/rift-webdl-base:4
#
# The tag is the contract: `docker/webdl/Dockerfile` starts FROM `ghcr.io/nopethedev/rift-webdl-base:${BASE_VERSION}`.
# Bump BASE_VERSION when, and only when, one of these changes:
#   - a package in the apt list below,
#   - `playwright-captcha`, `patchright` or `playwright` (pip, pinned) or the Chromium builds their `install` downloads,
#   - this file itself.
# A normal commit changes none of them, so it never rebuilds or re-pulls this image.
#
# Base version history:
#   - v1 / v2: the Firefox-based patched browser, Python, ffmpeg, Xvfb.
#   - v3: added a second browser (Chrome) plus a separate Turnstile token service and a Firefox addon.
#   - v4: those are gone. One Chromium: Patchright 1.64.4 first, stock Playwright 1.66.0 as the fallback, both cleared
#     by playwright-captcha 0.1.5's ClickSolver (no Firefox/Gecko libraries).
#
# Sizes: this image is the big one. See what it really is with
#
#   docker image inspect --format '{{.Size}}' ghcr.io/nopethedev/rift-webdl-base:4
#   time docker pull ghcr.io/nopethedev/rift-webdl-base:4
#
# The second command is the honest one for a patch: after a code commit, pulling `rift-webdl:<sha>` fetches only the
# layers above this base, and `docker history` shows them.
# syntax=docker/dockerfile:1
ARG BASE_VERSION=4
FROM node:22-bookworm-slim
ARG BASE_VERSION=4
LABEL org.opencontainers.image.source="https://github.com/nopethedev/rift" \
      org.opencontainers.image.title="rift-webdl-base" \
      org.opencontainers.image.description="Rift video-host base: Python, Chromium via Patchright with Playwright fallback, playwright-captcha, ffmpeg, Xvfb, xdotool" \
      org.opencontainers.image.version="$BASE_VERSION" \
      org.opencontainers.image.licenses="MIT"
ENV NEXT_TELEMETRY_DISABLED=1 \
    DEBIAN_FRONTEND=noninteractive \
    # Both browser packages install and read their Chromium builds here. A fixed path outside /root and /home/node means
    # the build (as root) and the app (as node) agree without a runtime download or extra environment setup.
    PLAYWRIGHT_BROWSERS_PATH=/opt/webdl-browsers
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates openssl tini curl \
      python3 python3-venv python3-pip make g++ \
      # Chromium / Playwright system libraries (Debian bookworm). No Gecko libraries (no GTK, no libdbus-glib,
      # no libxt, no libgdk-pixbuf): Chromium only needs NSS, ATK/AT-SPI, Cairo/Pango, GBM, ALSA, X11/XCB and its usual
      # companion libraries. `x11-utils` and `xdotool` below are for headed mode and the OS press step.
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
      libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 libatspi2.0-0 libx11-6 libx11-xcb1 \
      libxcb1 libxcb-shm0 libxcb-render0 libxcb-dri3-0 libxcb-glx0 libxext6 libxrender1 libxi6 libxtst6 libxss1 \
      libdbus-1-3 libglib2.0-0 libfontconfig1 libfreetype6 fontconfig \
      # A virtual display for headed mode (WEB_DL_HEADLESS=false), and the X client libraries Chromium draws with.
      # No desktop, no window manager: Xvfb only. The same display serves the VNC screen sharing and the OS press step.
      xvfb \
      # `xdotool` moves the real X pointer and presses the real button: the last press escalation needs it, and without it
      # that step silently fell back to the page's own synthetic click and the owner saw the box stay unchecked.
      # `x11-utils` (`xwininfo`, `xprop`) is the way to check a window's real position when the press mislands.
      xdotool x11-utils \
      fonts-dejavu-core fonts-liberation \
 && rm -rf /var/lib/apt/lists/* \
 # yt-dlp (Rift Music on-demand engine A). Extractors age quickly: rebuild this base (or pull a newer tag) to update.
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp

# Python + the browser stack. Every package is pinned so a rebuild names exactly what it installed.
#   - playwright-captcha 0.1.5: the ClickSolver for Cloudflare Turnstile and interstitial challenges.
#   - patchright 1.64.4: stealth-patched Playwright, the preferred Chromium driver.
#   - playwright 1.66.0: stock Chromium fallback when Patchright cannot start.
# Both Chromium builds are baked in here (`install chromium`) and no runtime download is needed. The build prints what
# it installed.
RUN python3 -m venv /opt/webdl \
 && /opt/webdl/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/webdl/bin/pip install --no-cache-dir \
      "playwright-captcha==0.1.5" \
      "patchright==1.64.4" \
      "playwright==1.66.0" \
 && /opt/webdl/bin/python -m patchright install chromium \
 && /opt/webdl/bin/python -m playwright install chromium \
 && /opt/webdl/bin/python -c "import playwright_captcha, patchright, playwright, importlib.metadata as m; print('playwright-captcha', m.version('playwright-captcha'), 'patchright', m.version('patchright'), 'playwright', m.version('playwright'))"

# The folders the app mounts or writes at run time, so the top image does not have to create them on every commit.
# Xvfb writes its socket in /tmp/.X11-unix; the folder must exist and be writable by the app user.
RUN mkdir -p /app /media /transcode /music-cache /sink /lavalink-config /opt/whisper-models /whisper-models \
 && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
 && chown -R node:node /opt/webdl /opt/webdl-browsers /app /media /transcode \
 && chmod -R a+rX /opt/webdl /opt/webdl-browsers \
 && /opt/webdl/bin/python -c "import importlib.metadata as m; print('base image', '$BASE_VERSION', '- playwright-captcha', m.version('playwright-captcha'), '- patchright', m.version('patchright'), '- playwright', m.version('playwright'))"

WORKDIR /app
