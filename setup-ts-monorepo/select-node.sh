#!/usr/bin/env bash
set -euo pipefail
if [[ "$NODE_VERSION" == *$'\n'* || "$NODE_VERSION" == *$'\r'* ]]; then
  echo '::error::node-version must not contain a newline or carriage return' >&2
  exit 1
fi
if [[ -n "$NODE_VERSION" && -z "${NODE_VERSION//[[:space:]]/}" ]]; then
  echo '::error::node-version must not be whitespace-only' >&2
  exit 1
fi
if [[ "$INSTALL" != true && "$INSTALL" != false ]]; then
  echo '::error::install must be exactly true or false' >&2
  exit 1
fi
if [[ ! "$NX_DATABASE" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]]; then
  echo '::error::nx-db-name must use only letters, digits, dots, underscores, and hyphens and must not start with a dot' >&2
  exit 1
fi
if [[ -n "$NODE_VERSION" ]]; then
  echo "version=$NODE_VERSION" >> "$GITHUB_OUTPUT"
elif [[ -f .node-version || -f .nvmrc ]]; then
  if [[ -f .node-version ]]; then file=.node-version; else file=.nvmrc; fi
  if [[ -z $(tr -d '[:space:]' < "$file") ]]; then
    echo "::error::$file is empty" >&2
    exit 1
  fi
  echo "file=$file" >> "$GITHUB_OUTPUT"
else
  echo '::error::Set node-version or provide .node-version or .nvmrc' >&2
  exit 1
fi
