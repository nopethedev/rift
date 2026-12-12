#!/usr/bin/env bash
# Ask GitHub Container Registry for the tags of one commit, with an anonymous token.
#
#   scripts/check-image-tags.sh <short-sha>       # e.g. scripts/check-image-tags.sh ba3f926
#
# Both packages are public. The tag name carries the sha- prefix: `sha-<short>`. Asking for the bare short sha answers
# 404 and looks like a missing image, so this script always adds the prefix. The video-host image has no `latest` tag by
# design; only the app image does.
#
# Accept must list the OCI single-image type too (`application/vnd.oci.image.manifest.v1+json`). The app image is a
# multi-arch index, the video-host image is one OCI manifest, and without that type the registry answers 404
# `MANIFEST_UNKNOWN`, which looks exactly like a missing tag.
set -u

raw="${1:-}"
if [ -z "$raw" ]; then
  echo "usage: scripts/check-image-tags.sh <short-sha>" >&2
  exit 2
fi
tag="sha-${raw#sha-}"

fail=0
check() {
  local repo="$1" name="$2" required="$3"
  local token code
  token=$(curl -fsS "https://ghcr.io/token?scope=repository:nopethedev/${repo}:pull" 2>/dev/null |
    sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
  code=$(curl -s -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${token}" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://ghcr.io/v2/nopethedev/${repo}/manifests/${name}")
  printf '%-6s %-40s %s\n' "${repo}" "ghcr.io/nopethedev/${repo}:${name}" "${code}"
  if [ "$required" = "required" ] && [ "$code" != "200" ]; then
    fail=1
  fi
}

check rift "${tag}" required
check rift latest optional
check rift-webdl "${tag}" required
check rift-webdl main optional

if [ "$fail" -ne 0 ]; then
  echo "A sha tag is missing: is the Docker run on this commit green? Do not drop the sha- prefix." >&2
  exit 1
fi
