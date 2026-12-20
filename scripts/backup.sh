#!/usr/bin/env bash
# Backs up the Martify database and uploaded files. Run from the backend folder:  ./scripts/backup.sh [--out DIR] [--files DIR]
# Needs Node.js and the PostgreSQL command-line tools (pg_dump). If they are not on the PATH, set PG_BIN to their folder.
set -euo pipefail
cd "$(dirname "$0")/.."
exec npx tsx scripts/backup.mts "$@"
