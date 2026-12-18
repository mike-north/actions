#!/usr/bin/env bash
set -euo pipefail

if [[ ! ${NX_DB_NAME:-} =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo '::error::nx-db-name must contain only letters, digits, dots, underscores, and hyphens' >&2
  exit 1
fi
[[ $(uname -s) == Linux ]] || exit 0

mkdir -p "$NX_WORKSPACE_DATA_DIRECTORY"
cd "$NX_WORKSPACE_DATA_DIRECTORY"
shopt -s nullglob
canonical="$NX_DB_NAME.db"

# A previous runner's machine link must not be mistaken for a real database.
for db in *.db; do
  if [[ -L "$db" ]]; then rm -- "$db"; fi
done

# Nx can replace the machine link with a new database during a version upgrade.
# Discard ambiguous state instead of associating a WAL with the wrong database.
others=()
for db in *.db; do
  if [[ -f "$db" && "$db" != "$canonical" ]]; then others+=("$db"); fi
done
if (( ${#others[@]} > 1 )); then
  echo '::warning::Multiple noncanonical Nx databases found; starting with a cold Nx cache' >&2
  if [[ -d "${NX_CACHE_DIRECTORY:-}" ]]; then
    find "$NX_CACHE_DIRECTORY" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  fi
  find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  others=()
fi
if (( ${#others[@]} == 1 )); then
  source_db=${others[0]}
  rm -f -- "$canonical-wal" "$canonical-shm"
  mv -f -- "$source_db" "$canonical"
  for suffix in -wal -shm; do
    if [[ -e "$source_db$suffix" ]]; then mv -f -- "$source_db$suffix" "$canonical$suffix"; fi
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
if [[ "$machine_id.db" != "$canonical" ]]; then
  ln -s -- "$canonical" "$machine_id.db"
fi
