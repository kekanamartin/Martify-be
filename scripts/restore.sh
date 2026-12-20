#!/usr/bin/env bash
# Restores a backup into a SEPARATE local test database, then proves it matches.
#   ./scripts/restore.sh BACKUP_FOLDER [TEST_DB_NAME] [FILES_FOLDER]
# Example: ./scripts/restore.sh backups/martify-backup-20261221-101500 martify_restore_test ./restore-files
set -euo pipefail
cd "$(dirname "$0")/.."
FROM="${1:?Give the backup folder, e.g. backups/martify-backup-20261221-101500}"
DB="${2:-martify_restore_test}"
FILES="${3:-./restore-files}"
npx tsx scripts/restore.mts --from "$FROM" --db "$DB" --files-to "$FILES" --drop-existing
npx tsx scripts/verify-restore.mts --from "$FROM" --db "$DB" --files-to "$FILES"
