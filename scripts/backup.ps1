<#
 Backs up the Martify database and uploaded files (Windows PowerShell).
 Run from the backend folder:   .\scripts\backup.ps1 [-Out D:\martify-backups] [-Files .\storage]
 Needs Node.js and the PostgreSQL command-line tools (pg_dump.exe). If they are not on the PATH, set the PG_BIN
 environment variable to their folder first, for example:  $env:PG_BIN = "C:\Program Files\PostgreSQL\17\bin"
#>
param([string]$Out = "", [string]$Files = "")
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
$argsList = @("tsx", "scripts/backup.mts")
if ($Out) { $argsList += @("--out", $Out) }
if ($Files) { $argsList += @("--files", $Files) }
& npx @argsList
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
