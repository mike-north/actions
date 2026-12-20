#!/usr/bin/env bash
set -euo pipefail

if [[ ! ${NX_DB_NAME:-} =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]]; then
  echo '::error::nx-db-name must use only letters, digits, dots, underscores, and hyphens and must not start with a dot' >&2
  exit 1
fi
[[ $(uname -s) == Linux ]] || exit 0

mkdir -p "$NX_WORKSPACE_DATA_DIRECTORY"
cd "$NX_WORKSPACE_DATA_DIRECTORY"
shopt -s nullglob
# A previous runner's machine link must not be mistaken for a real database.
for db in *.db; do
  if [[ -L "$db" ]]; then rm -- "$db"; fi
done

# Preflight all moves before changing anything, so WAL files stay paired.
sources=()
targets=()
collision=false
for db in *.db; do
  [[ -f "$db" ]] || continue
  name=${db%.db}
  if [[ "$name" == "$NX_DB_NAME" ]]; then continue; fi
  if [[ "$name" == "$NX_DB_NAME"-* ]]; then
    version=${name#"$NX_DB_NAME"}
    if [[ "$version" =~ ^-v[0-9]+$ ]]; then continue; fi
  fi
  version=''
  if [[ "$name" =~ ^(.+)(-v[0-9]+)$ ]]; then version=${BASH_REMATCH[2]}; fi
  target="$NX_DB_NAME$version.db"
  if [[ -e "$target" ]]; then collision=true; fi
  for existing in "${targets[@]}"; do
    if [[ "$existing" == "$target" ]]; then collision=true; fi
  done
  sources+=("$db")
  targets+=("$target")
done
if [[ "$collision" == true ]]; then
  echo '::warning::Conflicting Nx databases found; starting with a cold Nx cache' >&2
  if [[ -d "${NX_CACHE_DIRECTORY:-}" ]]; then
    find "$NX_CACHE_DIRECTORY" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  fi
  find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
else
  for i in "${!sources[@]}"; do
    source_db=${sources[$i]}
    target=${targets[$i]}
    rm -f -- "$target-wal" "$target-shm"
    mv -- "$source_db" "$target"
    for sidecar in -wal -shm; do
      if [[ -e "$source_db$sidecar" ]]; then mv -- "$source_db$sidecar" "$target$sidecar"; fi
    done
  done
fi

machine_id=machine
if [[ -f /var/lib/dbus/machine-id ]]; then
  machine_id=$(tr -d '[:space:]' < /var/lib/dbus/machine-id)
elif [[ -f /etc/machine-id ]]; then
  machine_id=$(tr -d '[:space:]' < /etc/machine-id)
fi
if [[ ! $machine_id =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo '::warning::Invalid machine ID; skipping the Nx database link' >&2
  exit 0
fi
for db in *.db; do
  [[ -f "$db" ]] || continue
  name=${db%.db}
  if [[ "$name" == "$NX_DB_NAME" ]]; then
    version=''
  else
    version=${name#"$NX_DB_NAME"}
    [[ "$version" =~ ^-v[0-9]+$ ]] || continue
  fi
  link="$machine_id$version.db"
  if [[ "$link" == "$db" ]]; then continue; fi
  if [[ -e "$link" || -L "$link" ]]; then
    echo '::warning::Nx database link name is already in use; skipping the link' >&2
    continue
  fi
  ln -s -- "$db" "$link"
done
