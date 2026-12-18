#!/usr/bin/env bash
set -euo pipefail
# Some Nx versions, including 22, ignore NX_DB_NAME and use a machine ID.
# Persist the artifacts and database together, and link it after restore.
# Explicit paths also avoid changes in Nx's default cache location.
echo "NX_DB_NAME=$NX_DATABASE" >> "$GITHUB_ENV"
echo "NX_CACHE_DIRECTORY=$NX_TEMP_ROOT/cache" >> "$GITHUB_ENV"
echo "NX_WORKSPACE_DATA_DIRECTORY=$NX_TEMP_ROOT/workspace-data" >> "$GITHUB_ENV"
