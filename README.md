# Martify API (backend)

Martify is an online marketplace for South Africa. Many vendors sell on one site; Martify takes a commission, runs warehouses,
distribution centres and Retail Points (pick-up shops), delivers with couriers (Shipday), and pays vendors every week.
This folder is the API: everything the website and the staff, vendor and driver screens talk to.
The website is in the separate `frontend` repository.

What is built (Modules 1 to 4):

| Module | What it covers |
| --- | --- |
| 1. Foundation | Users, roles and permissions, vendor sign-up and approval, catalogue, settings, audit log |
| 2. Selling | Cart, checkout, orders split per vendor, order status engine, stock reservation, PayFast payments, invoices (PDF), coupons and promotions, reviews, support tickets |
| 3. Logistics | Nine provincial warehouses, stock ledger, vendor inbound shipments, pick and pack, distribution centres and manifests, Retail Points with one-time collection codes, Shipday delivery, driver tasks, returns |
| 4. Money, reports and safety | Ledger and wallets, commissions, weekly payouts, refunds and disputes, customer wallet, reports with CSV and Excel, security measures, data retention and privacy, integrations and API keys, backup and restore |

## Tech stack

Node.js 20+, TypeScript, Express 5, PostgreSQL 17 with Prisma 6, zod (input checks), pino (logs), pg-boss (background jobs, stored in the same database), vitest and supertest (tests).

## What you need first

- Node.js 20 or newer and npm.
- PostgreSQL 17 on your own computer. Either Docker Desktop (`docker compose up -d db` from this folder) or, without Docker, `npm run db:local` (runs PostgreSQL 17 from npm in `.local-pg`).
- For backups only: the PostgreSQL command-line tools `pg_dump` and `pg_restore`, version 17 or newer.
- Use **only a local database** for development and tests. Never point `DATABASE_URL` at a real or shared database.

## Set up on Windows (PowerShell)

1. Start a local PostgreSQL (pick one, leave it running):
   ```powershell
   docker compose up -d db          # from the backend folder, or
   cd backend; npm run db:local     # no Docker; keep this window open
   ```
2. In a second window:
   ```powershell
   cd backend
   npm install
   Copy-Item .env.example .env      # then open .env and replace JWT_SECRET with a long random string
   npx prisma generate
   npx prisma migrate deploy        # creates the tables
   npm run db:seed                  # test accounts, products, warehouses, demo orders (safe to run again)
   npm run dev                      # API on http://localhost:4000/api/v1
   ```
3. Optional, in a third window, the worker (scheduled jobs). It is not needed while `RUN_WORKER_IN_API=true`, which is the default:
   ```powershell
   npm run dev:worker
   ```
4. Check it works: open `http://localhost:4000/api/v1/health`. It answers `{"status":"ok"}` only if the database answers.
5. Start the website from the `frontend` folder (see its README).

When you update an existing copy: stop the API and the worker first (Windows locks the Prisma engine file during `prisma generate`), then run `npm install`, `npx prisma generate`, `npx prisma migrate deploy`, `npm run db:seed`, and start again.

## Test accounts

Created by the seed (`prisma/seed.ts`, data in `src/seed/`). All are fake, password `Martify#Test2026`. This password is public; demo data is never loaded when `NODE_ENV=production`.

| Role | Email |
| --- | --- |
| Super Admin | superadmin@martify.test |
| Marketplace Admin | marketplace.admin@martify.test |
| Finance Admin | finance.admin@martify.test |
| Warehouse Manager, Gauteng | warehouse.gp@martify.test (other provinces: warehouse.kzn, .wc, .ec, .fs, .lp, .mp, .nw, .nc) |
| Warehouse picker / receiver, Gauteng | picker.gp@martify.test, receiver.gp@martify.test |
| Warehouse picker / receiver, KwaZulu-Natal | picker.kzn@martify.test, receiver.kzn@martify.test |
| Distribution Centre manager | dc.gp@martify.test, dc.kzn@martify.test |
| Retail Point operator | retailpoint.rosebank@martify.test, retailpoint.umhlanga@martify.test |
| Vendor, approved, VAT registered (Ubuntu Home & Tech) | vendor.ubuntu@martify.test |
| Vendor, approved, not VAT registered (Karoo Craft Co.) | vendor.karoo@martify.test |
| Vendor, approved, VAT registered, warehouse stock (Coastal Office Supply) | vendor.coastal@martify.test |
| Vendor, pending approval / suspended | vendor.kiln@martify.test / vendor.tanner@martify.test |
| Delivery partner | driver@martify.test |
| Customer | customer@martify.test |

Staff sign in at `/staff/login` and need a 6-digit code sent by email. With `MAIL_DRIVER=console` and `DEV_OUTBOX=true` read it at `http://localhost:4000/api/v1/dev/outbox?to=<email>`.
Demo orders `MTF-26-DEMO01` to `DEMO13`: `DEMO01` waits at the Rosebank Retail Point (collection code `123456`); the others are delivered orders over the last two months with refunds, so reports and payouts show numbers.

## Run the tests

```powershell
npm test                 # about 245 tests, about a minute
npx tsc -p tsconfig.build.json --noEmit   # type check
```

The tests start their own throwaway PostgreSQL on port 5544 and delete it afterwards. They never touch your database.
An end-to-end smoke check against a running stack: `node scripts/e2e-smoke.mjs http://localhost:4000/api/v1` (needs `DEV_OUTBOX=true`, `PAYFAST_MODE=mock`, `SHIPDAY_MODE=mock`; restart the API between two runs because the sign-in limiter counts attempts).
Manual test lists per module are in `docs/module-*-test-checklist.md`.

## Main npm scripts

| Script | What it does |
| --- | --- |
| `npm run dev` / `npm run dev:worker` | API / worker with automatic restart |
| `npm run build`, `npm start`, `npm run start:worker` | compile to `dist/` and run it (production) |
| `npm run db:local` | local PostgreSQL 17 without Docker |
| `npm run db:deploy` (same as `npx prisma migrate deploy`) | apply migrations. Safe on any database; the only command to use on a server |
| `npm run db:migrate` | create a new migration (development only) |
| `npm run db:seed` | reference data and demo data (set `SEED_DEMO=false` for reference data only) |
| `npm run db:reset` | **deletes** the local database and seeds it again (local only) |
| `npm run backup`, `npm run restore`, `npm run restore:verify` | backup and restore (see below) |
| `npm test`, `npm run typecheck` | tests and type check |

## Folder structure

- `src/app.ts`, `server.ts`, `worker.ts`: the web app, the API process and the job worker.
- `src/config/env.ts`: reads and checks every environment variable at start-up (and refuses unsafe production settings).
- `src/modules/`: the features. `auth`, `account`, `catalogue`, `vendor`, `admin`, `ops`, `public`, `dev` (Modules 1 and 2 helpers); `commerce` (cart, checkout, pricing in cents, order status engine, PayFast, invoices, promotions, privacy); `logistics` (warehouses, stock, picking, distribution centres, Retail Points, returns, Shipday adapter, driver and webhook routes); `finance` (ledger, wallets, commissions, payouts, refunds, reconciliation); `reports`; `integrations`.
- `src/lib/router.ts`: every route must declare who may call it (public, signed in, or a permission). `src/rbac/permissions.ts` lists roles and permissions.
- `src/middleware/`: rate limits, error handling, origin check, upload checks, sign-in. `src/services/`: email, SMS (mock), file storage, job queue, settings, audit log, notifications.
- `src/jobs/`: scheduled jobs (never-used account clean-up, unpaid order expiry, deletion requests, Retail Point reminders, delivery retries).
- `src/seed/`, `prisma/`: seed data, `schema.prisma`, `migrations/`.
- `scripts/`: backup, restore and verify scripts, local PostgreSQL, smoke test.
- `tests/`: automated tests. `docs/`: API notes and checklists. `Dockerfile`, `.github/workflows/ci.yml`: image and CI.

## Money in one paragraph (Module 4)

Every movement of money is a balanced posting in an append-only ledger (the database refuses edits and deletes), grouped into wallets for the customer, vendor, Retail Point, delivery partner and Martify. Commission is a percentage by category (with vendor overrides) and is recorded when a parcel is delivered. Vendors are paid weekly: Finance creates a payout run, reviews and approves it, pays by bank transfer and marks it paid. Refunds go back to the original payment or to the customer's wallet and take the vendor's share from the next payout. A daily reconciliation checks the ledger against payments, refunds and wallets. Reports (11, with date filters and CSV or Excel downloads) show a green check when their totals agree with the ledger. Details: `docs/api-module-4a.md`, `docs/api-module-4b.md`.

## Security and data protection

Rate limits (sign-in, codes, password reset, collection codes, top-ups, checkout) with plain-English messages; every input checked by zod; security headers, CORS only for `CORS_ORIGINS`, an origin check on state-changing requests; uploads checked by type, size and file content; no stack traces in answers, every unexpected error logged with a request id; bank numbers and private documents encrypted at rest (`DATA_ENCRYPTION_KEY`); audit log for money actions.
Privacy: order and financial records are kept 5 years and the database refuses to delete them earlier; accounts opened but never used are removed after 6 months (starts in preview mode: `retention.unused_accounts_dry_run`); customers can download their data and ask for deletion (financial records stay, without contact details).
Integrations: the admin page lists PayFast and Shipday events, retries failed Shipday handling, and creates API keys (shown once, stored hashed).

## Environment variables

Copy `.env.example` to `.env`. Every variable is explained there. Nothing real is ever committed: `.env` is git-ignored. In staging and production set the same names as environment variables on the server.

| Group | Variables | Purpose |
| --- | --- | --- |
| Core | `NODE_ENV`, `PORT`, `LOG_LEVEL` | mode (`production` turns on strict checks), port, log detail |
| Addresses | `APP_URL`, `CORS_ORIGINS`, `API_PUBLIC_URL`, `PUBLIC_FILES_URL` | website address, allowed browser origins, public API address (PayFast sends notifications here), public file address |
| Database | `DATABASE_URL` | PostgreSQL connection |
| Secrets | `JWT_SECRET`, `JWT_TTL`, `DATA_ENCRYPTION_KEY`, `DATA_ENCRYPTION_KEY_PREVIOUS` | sign-in tokens, encryption key (64 hex characters), old key while rotating |
| Files | `STORAGE_DRIVER`, `STORAGE_LOCAL_DIR`, `S3_*` | local disk or S3-compatible bucket |
| Email and SMS | `MAIL_DRIVER`, `MAIL_FROM`, `SMTP_*`, `SMS_DRIVER` | console or SMTP email; SMS is mock only |
| Jobs | `QUEUE_DRIVER`, `RUN_WORKER_IN_API` | job queue and whether the worker runs inside the API |
| PayFast | `PAYFAST_MODE`, `PAYFAST_MERCHANT_ID`, `PAYFAST_MERCHANT_KEY`, `PAYFAST_PASSPHRASE`, `PAYFAST_VALID_HOSTS`, `PAYFAST_SIMULATOR` | payments |
| Shipday | `SHIPDAY_MODE`, `SHIPDAY_API_KEY`, `SHIPDAY_API_URL`, `SHIPDAY_WEBHOOK_SECRET`, `SHIPDAY_SIMULATOR` | delivery |
| Development only | `DEV_OUTBOX`, `PAYFAST_SIMULATOR`, `SHIPDAY_SIMULATOR` | helpers that must be off in production |
| Scripts | `SEED_DEMO`, `BACKUP_DIR`, `PG_BIN`, `RESTORE_ADMIN_URL`, `MARTIFY_ALLOW_REMOTE_BACKUP` | seed, backup and restore |

In production the API refuses to start if: PayFast or Shipday is in mock mode, `PAYFAST_SIMULATOR` or `DEV_OUTBOX` is true, `JWT_SECRET` is shorter than 32 characters, the encryption key is all zeros, or `CORS_ORIGINS` has `*` or a non-https address.

## Payments: PayFast mock, sandbox, live

Set `PAYFAST_MODE`:
- `mock` (default, local only): no account needed. Checkout opens a local pay page (`/api/v1/dev/payfast/pay`) with Pay now, Payment fails and Cancel. Each button sends a signed notification through the same checks as a real one. An order is paid only by that server-side notification, never by the return page.
- `sandbox`: PayFast's test site. Needs the sandbox merchant id, key and passphrase and an `API_PUBLIC_URL` that PayFast can reach (staging or a tunnel).
- `live`: real money. Same variables with live values.
Keep `PAYFAST_SIMULATOR=true` only on your own computer.

## Delivery: Shipday mock or live

Set `SHIPDAY_MODE`:
- `mock` (default): deliveries stay inside Martify. Administrators move a delivery forward with the simulator (`SHIPDAY_SIMULATOR=true`).
- `live`: tasks go to Shipday. Needs `SHIPDAY_API_KEY` and `SHIPDAY_WEBHOOK_SECRET`; in Shipday set the webhook address to `API_PUBLIC_URL/api/v1/webhooks/shipday` with the same secret in the `token` header. The live field names are not yet checked against a real account (`docs/shipday-api-check.md`).

## Backup and restore

Needs `pg_dump` and `pg_restore` 17 or newer (set `PG_BIN` if they are not on the PATH).
```powershell
npm run backup                                            # or .\scripts\backup.ps1  /  ./scripts/backup.sh
.\scripts\restore.ps1 -From backups\martify-backup-<date> -Database martify_restore_test   # or ./scripts/restore.sh <folder>
```
A backup folder holds the database dump, the uploaded files, a manifest with row counts and checksums. A restore never overwrites the working database: it goes into a separate test database (the name must contain `restore` or `test`) and then proves itself (row counts, ledger totals, files, ledger reconciliation). Keep `DATA_ENCRYPTION_KEY` safe separately, because private documents cannot be read without it. Full guide: `docs/manuals/backup-restore-and-launch.md`.

## Documentation

- `docs/api-module-2.md`, `api-module-3.md`, `api-module-4a.md`, `api-module-4b.md`: every endpoint, who can call it, and how each module works.
- `docs/module-*-test-checklist.md`: manual tests per module.
- `docs/staging-deployment.md`: Docker images, environment, migrations, PayFast sandbox check. An example compose file for staging is `docker-compose.staging.example.yml`.
- `docs/shipday-api-check.md`: what to confirm on the real Shipday account.
- Role guides, training and the owner's credential list (names only): `docs/manuals/`.

## Hosting on Vercel (staging)

The API can run as a Vercel serverless function (`api/index.ts` and `vercel.json`), with Vercel Cron instead of the pg-boss worker, an S3-compatible bucket instead of the local disk, and direct browser-to-bucket uploads. Local development is unchanged. Setup, environment variables, cron schedules, bucket rules and the list of things that could not be checked: [docs/vercel-staging.md](docs/vercel-staging.md).
