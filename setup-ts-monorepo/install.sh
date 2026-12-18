#!/usr/bin/env bash
set -euo pipefail
read -r -a args <<< "$INSTALL_ARGS"
pnpm install --frozen-lockfile ${args[@]+"${args[@]}"}
