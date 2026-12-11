#!/bin/sh
# Run the Camoufox sidecar from the published image, for a host that cannot install GTK and the browser itself.
#
# The app spawns one process per capture and passes the script (or `-c` for the install check) as the first argument:
#
#   CAMOUFOX_PYTHON=scripts/camoufox/camoufox-docker.sh
#   CAMOUFOX_SCRIPT=/app/scripts/camoufox/capture.py
#
# The image has the script at that path and the browser baked in. Without `--network host` the browser cannot reach the
# host sites on Linux; on Docker Desktop (macOS/Windows) drop that flag and it still works.
set -eu

IMAGE="${CAMOUFOX_DOCKER_IMAGE:-ghcr.io/nopethedev/rift-webdl:main}"

exec docker run --rm -i \
  --network host \
  --cap-add SYS_ADMIN \
  "$IMAGE" \
  /opt/camoufox/bin/python "$@"
