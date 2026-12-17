#!/bin/sh
# Run the browser sidecar from the published image, for a host that cannot install Chromium and its libraries.
#
# The app spawns one process per capture and passes the script (or `-c` for the install check) as the first argument:
#
#   WEB_DL_PYTHON=scripts/browser/browser-docker.sh
#   WEB_DL_SCRIPT=/app/scripts/browser/capture.py
#
# The image has the script at that path and the browser baked in. Without `--network host` the browser cannot reach the
# host sites on Linux; on Docker Desktop (macOS/Windows) drop that flag and it still works.
set -eu

IMAGE="${WEB_DL_DOCKER_IMAGE:-ghcr.io/nopethedev/rift-webdl:main}"

exec docker run --rm -i \
  --network host \
  --cap-add SYS_ADMIN \
  "$IMAGE" \
  /opt/webdl/bin/python "$@"
