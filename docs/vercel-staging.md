# Martify on Vercel (staging)

The website and the API are two separate Vercel projects. Local development does not change: `npm run dev`, the local PostgreSQL, pg-boss and the local disk work as before.

| Project | Repo folder | Vercel settings |
|---|---|---|
| API | `backend/` | Framework: **Other**. Install `npm ci`. Build `npm run vercel-build` (set by `vercel.json`). Node 20 or 22. Root directory: the repo root. |
| Website | `frontend/` | Framework: **Vite**. Build `npm run build`, output `dist` (set by `vercel.json`, which also adds the refresh/deep-link rewrite). |

How the API runs on Vercel: `api/index.ts` exports the Express app, and `vercel.json` sends every path to it, so addresses stay `/api/v1/...` and `/files/...`. There is no worker: the eight background jobs are called by **Vercel Cron** (below).

## 1. Order of setup
1. Choose the database host and the file storage (see "Decisions" at the end). Create a PostgreSQL 17 database and a bucket.
2. Run the migrations against the staging database from your PC (section 4).
3. Seed the reference data and the first admin (section 5).
4. Create the **API** project with the variables in table A. Give it a fixed address and switch off Deployment Protection for it (section 6).
5. Create the **website** project with the variable in table B. Add its address to the API's `CORS_ORIGINS` and `APP_URL`, then redeploy the API.
6. Set the bucket CORS and lifecycle rules (section 3).
7. Check `https://<api>/api/v1/health`, then sign in on the website, upload a photo, and make one PayFast sandbox payment.

## 2. Environment variables

Values below are placeholders. Never commit real values. Mark secrets as "Sensitive" in Vercel.

### A. API project (`backend/`)

| Name | Purpose | Example placeholder |
|---|---|---|
| `NODE_ENV` | Strict start-up checks. Use `production` on Vercel. | `production` |
| `APP_ENV` | Kind of site: `staging` or `production`. | `staging` |
| `DATABASE_URL` | **Pooled** database address used by the API. | `postgresql://USER:PASSWORD@POOLER-HOST:6543/martify?pgbouncer=true&connection_limit=1` |
| `JWT_SECRET` | Signs sign-in tokens. 32+ random characters; the `.env.example` placeholder is refused. | `<64 hex characters from a generator>` |
| `JWT_TTL` | How long a sign-in lasts. | `7d` |
| `DATA_ENCRYPTION_KEY` | 64 hex characters. Encrypts bank numbers and private files. Keep a safe copy. | `<64 hex characters from a generator>` |
| `CORS_ORIGINS` | Website address(es), https, comma separated, exact (no trailing slash, no `*`). | `https://your-website-staging.example` |
| `APP_URL` | Website address: PayFast return and cancel pages, email links. | `https://your-website-staging.example` |
| `API_PUBLIC_URL` | This API's public address: PayFast notify URL and Shipday webhook. | `https://your-api-staging.example` |
| `PUBLIC_FILES_URL` | Public base address of product pictures (choose once). Empty = `API_PUBLIC_URL/files`. | `https://files-staging.your-domain.example` |
| `STORAGE_DRIVER` | Must be `s3` on Vercel. | `s3` |
| `S3_ENDPOINT` | Provider address (empty for AWS S3). | `https://ACCOUNT-ID.r2.cloudflarestorage.com` |
| `S3_REGION` | Region (`auto` for Cloudflare R2). | `auto` |
| `S3_BUCKET` | Bucket name. | `martify-staging-files` |
| `S3_ACCESS_KEY_ID` | Storage access key id. | `<storage access key id>` |
| `S3_SECRET_ACCESS_KEY` | Storage secret key. | `<storage secret key>` |
| `S3_FORCE_PATH_STYLE` | Only for MinIO-type providers. | `false` |
| `MAIL_DRIVER` | `smtp` in staging (staff sign-in codes are emailed). | `smtp` |
| `MAIL_FROM` | Sender. | `Martify Staging <no-reply@your-domain.example>` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` | Mail server (a sandbox inbox is fine). | `smtp.your-mail-provider.example` / `587` / `<user>` / `<password>` |
| `SMS_DRIVER` | Only `mock` exists. | `mock` |
| `PAYFAST_MODE` | `sandbox` in staging, `live` in production. `mock` is refused. | `sandbox` |
| `PAYFAST_MERCHANT_ID` / `PAYFAST_MERCHANT_KEY` / `PAYFAST_PASSPHRASE` | From the PayFast (sandbox) account. | `<merchant id>` / `<merchant key>` / `<passphrase>` |
| `PAYFAST_VALID_HOSTS` | PayFast hosts allowed to send notifications. | `www.payfast.co.za,sandbox.payfast.co.za,w1w.payfast.co.za,w2w.payfast.co.za` |
| `PAYFAST_SIMULATOR` | Must be `false`. | `false` |
| `SHIPDAY_MODE` | `mock` is allowed in staging, refused in production. | `mock` |
| `SHIPDAY_API_KEY` / `SHIPDAY_WEBHOOK_SECRET` | Only when `SHIPDAY_MODE=live`. | `<api key>` / `<long random value>` |
| `SHIPDAY_SIMULATOR` | Lets admins move a mock delivery forward (staging only, ignored in production). | `true` |
| `DEV_OUTBOX` | Must be `false`. | `false` |
| `CRON_SECRET` | Secret for the cron addresses (Vercel sends it as `Authorization: Bearer ...`). 32+ random characters. | `<64 hex characters from a generator>` |
| `RATE_LIMIT_STORE` | Where limits are counted. Empty = `postgres` on Vercel. | `postgres` |
| `LOG_LEVEL` | Log detail. | `info` |

Not set on Vercel: `DIRECT_URL`, `SEED_*`, `PORT`, `QUEUE_DRIVER`, `RUN_WORKER_IN_API`, `STORAGE_LOCAL_DIR`. `DIRECT_URL` and `SEED_*` are given in your own shell when you run the migration or seed commands.

The API refuses to start (clear error in the Vercel logs) when, in staging or production: `JWT_SECRET` is under 32 characters, repeats one character, or still looks like the example value; `DATA_ENCRYPTION_KEY` is all zeros or repeats; `DEV_OUTBOX` or `PAYFAST_SIMULATOR` is on; `PAYFAST_MODE=mock`; `CORS_ORIGINS`, `APP_URL`, `API_PUBLIC_URL` or `PUBLIC_FILES_URL` is not https or contains localhost; `STORAGE_DRIVER=local` on Vercel; S3 settings are missing; `CRON_SECRET` is weak. In production also `SHIPDAY_MODE=mock`.

### B. Website project (`frontend/`)

| Name | Purpose | Example placeholder |
|---|---|---|
| `VITE_API_URL` | Full API address including `/api/v1`. Baked in at build time: redeploy after changing it. | `https://your-api-staging.example/api/v1` |

`VITE_API_PROXY` and `VITE_STUB_LATENCY` are for development only. Anything starting with `VITE_` is public: never put a secret in it.

### C. Only on your own PC, when you run the migration or seed commands

| Name | Purpose | Example placeholder |
|---|---|---|
| `DIRECT_URL` | Direct (non-pooled) database address, for `npm run db:deploy:direct` only. | `postgresql://USER:PASSWORD@DIRECT-HOST:5432/martify` |
| `APP_ENV` | Tells the seed this is staging. | `staging` |
| `DATABASE_URL` | The same value as `DIRECT_URL` for the seed (the seed has no direct-URL step). | `postgresql://USER:PASSWORD@DIRECT-HOST:5432/martify` |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` | First Super Admin (12+ characters, asked to change at first sign-in). | `<admin email>` / `<one-time password>` |
| `SEED_DEMO` / `SEED_DEMO_PASSWORD` | Optional demo data on staging; the demo password must be your own. | `true` / `<12+ characters>` |

## 3. Cron jobs (replace pg-boss on Vercel)

Each job is called with `GET /api/v1/internal/cron/<job>` and the `CRON_SECRET`. A database lease (`job_locks` table) stops a job running twice at once: a second call answers `skipped`. A run that crashes frees the job after 10 minutes. The last run, result and duration of every job are saved in `job_locks`; `GET /api/v1/internal/cron` (same secret) lists them. Without `CRON_SECRET` the addresses answer 404.

Vercel Cron uses **UTC**. South Africa is UTC+2 with no daylight saving, so fixed daily times move back two hours. The schedules are in `vercel.json` (generated from `src/jobs/registry.ts`; a test checks they agree).

| Job | What it does | South African time | `vercel.json` (UTC) | Paid Vercel plan? |
|---|---|---|---|---|
| `orders.expire-unpaid` | Cancels unpaid orders, frees reserved stock | every minute | `* * * * *` | **Yes** |
| `logistics.retry-tasks` | Re-sends delivery tasks that never reached Shipday | every 5 minutes | `*/5 * * * *` | **Yes** |
| `retailpoint.reminders` | Collection reminders, expired holds | hourly at :05 | `5 * * * *` | **Yes** |
| `finance.release-funds` | Commission catch-up, release of due funds | hourly at :10 | `10 * * * *` | **Yes** |
| `accounts.delete-unused` | Never-used accounts (dry run unless switched off in Settings) | 02:30 daily | `30 0 * * *` | No |
| `privacy.process-deletions` | Account deletion requests | 02:45 daily | `45 0 * * *` | No |
| `finance.reconcile` | Nightly ledger check | 03:30 daily | `30 1 * * *` | No |
| `finance.weekly-payout` | Creates the draft weekly payout run (on the weekday set in Settings) | 06:00 daily | `0 4 * * *` | No |

Vercel's free (Hobby) plan only accepts cron jobs that run **once a day**, and a `vercel.json` with a more frequent schedule is refused at deploy time (check the current limits in the Vercel docs). On the free plan: remove the four "Yes" jobs from `crons` in `vercel.json` and call those four addresses from a free outside scheduler instead (for example a scheduled GitHub Actions workflow or cron-job.org) with the header `Authorization: Bearer <CRON_SECRET>`. Unpaid orders then hold their stock until the next call, so call `orders.expire-unpaid` at least every 5 minutes. On a paid plan the file works as it is.

Local development and Docker are unchanged: `RUN_WORKER_IN_API=true` (or `npm run dev:worker`) starts the same jobs with pg-boss.

## 4. Database and migrations
- The API uses the pooled `DATABASE_URL` (Prisma connects on the first query and reuses the connection while the function stays warm; the Linux engine is built in through `binaryTargets`, and `prisma generate` runs in `npm run vercel-build`).
- Migrations use the direct address and are a separate step, never part of a request. From `backend/` on your PC:
  - PowerShell: `$env:DIRECT_URL = "postgresql://USER:PASSWORD@DIRECT-HOST:5432/martify"; npm run db:deploy:direct -- --yes`
  - Check only: `npm run db:deploy:direct -- --status`
  The command prints the database name and host (never the password) and needs `--yes` for any database that is not on your PC. Run it before promoting a deployment that has new migrations.
- Never run `db:reset` or demo seeding against a database that holds real data.

## 5. Seeding staging
Reference data (roles, settings, warehouses, categories) and one admin, from your PC (the seed reads `DATABASE_URL`, so point it at the direct address for this command):

```
$env:APP_ENV = "staging"
$env:DATABASE_URL = "<direct database address>"
$env:SEED_ADMIN_EMAIL = "<admin email>"
$env:SEED_ADMIN_PASSWORD = "<one-time password, 12+ characters>"
npm run db:seed
```
Without `SEED_DEMO=true` no demo accounts are created. For demo data on staging also set `SEED_DEMO=true` and `SEED_DEMO_PASSWORD` (your own value; the built-in demo password is public and is refused on staging). Demo data on production is refused. Staff sign in with a code sent by email, so staging needs a working `SMTP_*` setup.

## 6. Vercel project settings
- **Deployment Protection**: Vercel can put a login wall in front of a deployment. PayFast (notify), Shipday (webhook) and Vercel Cron cannot sign in, so the API project must not have it on (or must use a bypass for `/api/v1/payments/payfast/itn`, `/api/v1/webhooks/shipday` and `/api/v1/internal/cron/*`). The API still checks the PayFast signature and sender address, the Shipday token and the cron secret itself.
- **Fixed addresses**: use stable domains or aliases for both projects. Preview deployment addresses change on every deploy and are not in `CORS_ORIGINS`.
- **Function time**: `vercel.json` asks for up to 60 seconds. Report exports and payout runs on a large database may need a higher limit on a paid plan.
- **Request size**: Vercel refuses request bodies over about 4.5 MB. Photos and documents therefore go straight to the bucket (direct upload) and the API only sees small requests. The delivery proof photo is sent as a small JSON body (about 700 KB after the browser shrinks it).

## 7. Storage bucket
Direct uploads: the browser asks the API for a signed address, `PUT`s the file into `incoming/...`, and the API then checks the real file type and size, stores it (private files are encrypted), and deletes the incoming copy. Local development keeps the old upload through the API.

- **CORS rule** on the bucket (allow your website address):
```json
[{ "AllowedOrigins": ["https://your-website-staging.example"], "AllowedMethods": ["PUT"], "AllowedHeaders": ["Content-Type", "Content-Length"], "MaxAgeSeconds": 600 }]
```
  (Cloudflare R2 shows the same rule in its own format in the bucket settings.)
- **Lifecycle rule**: delete objects with the prefix `incoming/` after 1 day (uploads that were never finished).
- **Public pictures**: `public/` can be made readable with a public bucket address or CDN, set as `PUBLIC_FILES_URL`. Without that, leave `PUBLIC_FILES_URL` empty: the API serves `/files/public/...` itself from the bucket. `private/` must never be public (it holds encrypted documents).
- Choose `PUBLIC_FILES_URL` once: picture addresses are saved with it. If it ever changes, the API rewrites old addresses of Martify's own files on the fly.

## 8. PayFast and Shipday addresses
- PayFast notify: `API_PUBLIC_URL/api/v1/payments/payfast/itn`. Return and cancel: `APP_URL/payment/result?...`. All three come from the two variables above; nothing is hard-coded.
- Shipday webhook: `API_PUBLIC_URL/api/v1/webhooks/shipday` with the header `token` set to `SHIPDAY_WEBHOOK_SECRET` (shown in Admin > Integrations).

## 9. Health
- `GET /api/v1/health` checks the API and the database (wakes a sleeping database).
- `GET /api/v1/health/live` answers without touching the database (for uptime monitors).

## 10. What could not be checked without a Vercel account
- The first real deploy: that Vercel builds `api/index.ts` with the Express app and the Prisma engine, the function size, and that the rewrite passes the original path (`/api/v1/...`) to Express.
- Prisma through the host's pooler (transaction mode) and a first request after the database slept.
- A signed upload from a real browser to a real bucket (the bucket CORS rule), and public picture addresses from the bucket or CDN.
- Vercel Cron actually calling the addresses, and which plan your account needs for the schedules.
- PayFast sandbox notifications reaching the API, and the ITN sender-address check behind Vercel's proxy (`trust proxy` is set to 1; if a real notification is refused as coming from the wrong address, tell us).
- Email delivery with a real SMTP account.
These are covered by automated tests only as far as they can be without the services: environment rules, cron secret and locks, the S3 driver with a stand-in client, signed-address creation, direct-upload checks, shared limits and the `vercel.json` schedules.

## Decisions for the project owner
1. **Database host** (PostgreSQL 17, pooled and direct addresses, backups, region close to South Africa, POPIA data-residency view).
2. **File storage** (recommended: Cloudflare R2 or another S3-compatible store) and a domain for public pictures.
3. **Vercel plan** (per-minute and hourly crons need a paid plan, otherwise use an outside scheduler for four jobs).
4. **Fixed staging domains** for the website and the API.
5. **Who may open staging** (public, or restricted), and whether demo data is wanted on it.
6. **Email provider** for staging (a sandbox inbox is enough; staff sign-in codes are sent by email).
7. **PayFast sandbox account details** from Martin; Shipday stays mock until the live account is ready.
