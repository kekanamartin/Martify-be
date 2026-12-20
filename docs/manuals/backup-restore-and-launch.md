# Backup, restore and launch readiness

Nothing here deploys anything. It is the configuration, the scripts and the checklist the owner uses when the time comes.

## 1. Backups

**What is backed up:** the PostgreSQL database and the uploaded files (`STORAGE_LOCAL_DIR`, default `backend/storage`). Private documents are stored encrypted: **keep `DATA_ENCRYPTION_KEY` safe separately** (a password manager and one paper copy). Without it bank numbers and private documents cannot be read, even from a good backup.

**Needs:** Node.js (already needed for the API) and the PostgreSQL command-line tools `pg_dump` and `pg_restore`, version 17 or newer (the same as the database server; an older tool refuses). On Windows install "PostgreSQL 17" tools only, or point `PG_BIN` to their folder, for example `$env:PG_BIN = "C:\Program Files\PostgreSQL\17\bin"`. The npm package that runs the local database does not include these tools.

From the `backend` folder:

```powershell
.\scripts\backup.ps1                       # Windows PowerShell
./scripts/backup.sh                        # Linux / macOS
npm run backup -- --out D:\martify-backups # same thing, another folder
```

Result: `backups/martify-backup-YYYYMMDD-HHMMSS/` with `database.dump`, `files.tar.gz`, `manifest.json` (row count of every table, ledger totals, file counts) and `checksums.sha256`. The password is never written anywhere. The script only backs up a database on the same computer; on the real server the owner sets `MARTIFY_ALLOW_REMOTE_BACKUP=yes` for a managed database.

**Schedule (production):** daily at night, keep 30 daily and 12 monthly copies, copy them off the server (another provider or location). A managed database with point-in-time recovery is even better; keep this script as the second safety net.

## 2. Restore, and proof that it works

A restore **never** overwrites the working database. It always goes into a separate test database whose name contains `restore` or `test`, and a separate files folder.

```powershell
.\scripts\restore.ps1 -From backups\martify-backup-20261221-101500 -Database martify_restore_test
./scripts/restore.sh backups/martify-backup-20261221-101500
```

The script (1) checks the checksums, (2) creates the test database, (3) restores, (4) unpacks the files, then runs the proof (`npm run restore:verify`):
- every table's row count equals the manifest,
- the ledger debit and credit totals are equal to the manifest,
- the restored files match in count and size,
- the app's own **ledger reconciliation** runs on the restored copy and must say OK.

It ends with `VERIFY PASSED` or lists exactly what differs (exit code 1). It was proven during the build: backup of the seeded database (88 tables, 704 rows, 25 files), restore into `martify_restore_test`, verify passed; after deleting one row in the copy the verify failed and named the table.

**Do a restore test every month, and after every migration**, and keep the output. To really recover from a disaster, the owner restores the dump into a new empty database with `pg_restore`, points `DATABASE_URL` at it, unpacks `files.tar.gz` into the storage folder and starts the API. Never restore over a live database without a fresh backup of it first.

## 3. Configuration for staging and production

Files: `backend/Dockerfile` (API, worker and migrations from one image), `frontend/Dockerfile` (static site with nginx), `docker-compose.yml` (development database only), `docker-compose.staging.example.yml` (example layout: api, worker, migrate, web). The compose example is parsed and checked; the images were not built here because Docker is not available in the build environment, so the first image build happens in CI or on the server. Existing guide: `backend/docs/staging-deployment.md`.

**Health check:** `GET /api/v1/health` answers `{ "status": "ok" }` only if the database answers. The image already has a Docker `HEALTHCHECK`. Use the same URL for uptime monitoring.

### Environment variables (names only, values go only on the server)
Core: `NODE_ENV`, `PORT`, `APP_URL`, `API_PUBLIC_URL`, `CORS_ORIGINS`, `LOG_LEVEL`
Database: `DATABASE_URL`
Secrets: `JWT_SECRET`, `JWT_TTL`, `DATA_ENCRYPTION_KEY`, `DATA_ENCRYPTION_KEY_PREVIOUS` (only while changing the key)
Files: `STORAGE_DRIVER`, `STORAGE_LOCAL_DIR`, `PUBLIC_FILES_URL`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
Email and SMS: `MAIL_DRIVER`, `MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMS_DRIVER`
Jobs: `QUEUE_DRIVER`, `RUN_WORKER_IN_API`
PayFast: `PAYFAST_MODE`, `PAYFAST_MERCHANT_ID`, `PAYFAST_MERCHANT_KEY`, `PAYFAST_PASSPHRASE`, `PAYFAST_VALID_HOSTS`, `PAYFAST_SIMULATOR`
Shipday: `SHIPDAY_MODE`, `SHIPDAY_API_KEY`, `SHIPDAY_API_URL`, `SHIPDAY_WEBHOOK_SECRET`, `SHIPDAY_SIMULATOR`
Development only (must be off in production): `DEV_OUTBOX`
Backup tools: `BACKUP_DIR`, `PG_BIN`, `MARTIFY_ALLOW_REMOTE_BACKUP`
Frontend build: `VITE_API_URL`

The API **refuses to start** in production if: `PAYFAST_MODE=mock`, `PAYFAST_SIMULATOR=true`, `SHIPDAY_MODE=mock`, `DEV_OUTBOX=true`, a short `JWT_SECRET`, an all-zero `DATA_ENCRYPTION_KEY`, or `CORS_ORIGINS` that contains `*` or a non-https address.

### Migration steps for every release
1. Take a backup (section 1) and run a restore test on it.
2. Run the migrations as their own step: `docker compose -f docker-compose.staging.example.yml run --rm migrate` (this is `npx prisma migrate deploy`; never `migrate dev` or `migrate reset` on a server).
3. First release only: load reference data (roles, permissions, settings, templates) as in `staging-deployment.md` section 5. Do **not** load demo data on production.
4. Start or update `api`, `worker`, `web`.
5. Check `/api/v1/health`, sign in as an administrator, open Business Reports and run the reconciliation.
Rollback: start the previous image. Migrations only add things, so the old image keeps working. Never undo a migration by hand on a database with real orders.

On a Windows developer PC (not for servers): stop the API and worker on port 4000 **before** `npx prisma generate` (Windows locks the query-engine file). `npx prisma migrate deploy` only needs the database to be running. Start the API again afterwards.

## 4. Launch checklist

Accounts and keys (see the handover document):
- [ ] Real domain with HTTPS, `APP_URL`, `API_PUBLIC_URL` and `CORS_ORIGINS` set to it.
- [ ] New `JWT_SECRET` and `DATA_ENCRYPTION_KEY` generated on the server, stored safely in two places.
- [ ] PayFast live merchant account, `PAYFAST_MODE=live`, ITN address given to PayFast, one real small test payment and refund.
- [ ] Shipday account, `SHIPDAY_MODE=live`, webhook address and token set in Shipday. The live field names are not verified yet: test one real delivery before opening.
- [ ] Email (SMTP) and SMS accounts working: one test of each.
- [ ] Demo accounts and demo data are **not** on production. Staff accounts are created with real people and strong passwords.

Money and rules:
- [ ] Commission rates, fees, delivery bands, weight limit, minimum payout entered in Commercial Settings (the planning document gave approaches but not numbers).
- [ ] Wallet top-ups stay off (`wallet.top_up_enabled`) until the Reserve Bank / legal position is settled.
- [ ] Information Officer named; privacy policy and terms published (Privacy page).

Safety:
- [ ] Backup runs nightly; one restore test passed this month; copies kept off the server.
- [ ] Reconciliation says balanced; Business Reports show green boxes.
- [ ] Retention clean-up previewed; switch off "only list them" only after reading the list.
- [ ] Health check monitored; logs collected (JSON on standard output).
- [ ] Rate limits and security headers confirmed (open the site, check the response headers).
- [ ] Staff trained with `staff-training-guides.md`.
