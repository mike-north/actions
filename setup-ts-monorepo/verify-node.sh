#!/usr/bin/env bash
set -euo pipefail
if [[ -z "${RESOLVED_NODE_VERSION:-}" ]]; then
  echo '::error::setup-node did not resolve a Node.js version; check node-version or the selected version file' >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo '::error::setup-node resolved a version but node is not on PATH' >&2
  exit 1
fi
