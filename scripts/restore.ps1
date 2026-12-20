<#
 Restores a backup into a SEPARATE local test database, then proves it matches (Windows PowerShell).
   .\scripts\restore.ps1 -From backups\martify-backup-20261221-101500 [-Database martify_restore_test] [-FilesTo .\restore-files]
 The target database name must contain "restore" or "test". The working database is never overwritten.
 If pg_restore.exe is not on the PATH, set $env:PG_BIN to the PostgreSQL bin folder first.
#>
param([Parameter(Mandatory = $true)][string]$From, [string]$Database = "martify_restore_test", [string]$FilesTo = ".\restore-files")
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
& npx tsx scripts/restore.mts --from $From --db $Database --files-to $FilesTo --drop-existing
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& npx tsx scripts/verify-restore.mts --from $From --db $Database --files-to $FilesTo
exit $LASTEXITCODE
