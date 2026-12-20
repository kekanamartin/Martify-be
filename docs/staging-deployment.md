# Staging deployment guide

This guide puts the Martify API (backend/) and the web app (frontend/) on one staging server with Docker.
It uses only placeholder values. Real secrets live in the server's environment file, never in git.

## 1. What you need

- A Linux server (2 vCPU, 4 GB RAM is enough for staging) with Docker and Docker Compose.
- A domain for staging, for example `staging.martify.co.za`, pointing at the server, with HTTPS
  (Caddy, Traefik or nginx with Let's Encrypt in front of the web container).
- A managed PostgreSQL 17 database for staging, or a PostgreSQL container with a backed-up volume.
- An SMTP account for email (or keep `MAIL_DRIVER=console` while testing).
- A PayFast sandbox account (merchant id, merchant key and passphrase from Settings > Developer settings).

## 2. Build the images

From each repository:

```bash
# backend/
docker build -t martify-api:staging .
# frontend/
docker build -t martify-web:staging --build-arg VITE_API_URL=/api/v1 .
```

CI (`.github/workflows/ci.yml` in each repo) builds the same images on every push, so a broken
Dockerfile shows up before deployment. Push the images to your registry (for example GitHub
Container Registry) when you are ready; CI does not push.

## 3. Environment file (on the server only)

Create `/opt/martify/staging.env` (chmod 600). Start from `backend/.env.example` and change at least:

| Variable | Staging value |
|---|---|
| `NODE_ENV` | `production` (staging runs exactly like production) |
| `APP_URL` | `https://staging.martify.co.za` |
| `API_PUBLIC_URL` | `https://staging.martify.co.za` (PayFast sends the ITN to `API_PUBLIC_URL/api/v1/payments/payfast/itn`) |
| `CORS_ORIGINS` | `https://staging.martify.co.za` |
| `DATABASE_URL` | the staging database URL |
| `JWT_SECRET` | a new long random string |
| `DATA_ENCRYPTION_KEY` | a new 64-character hex key (keep a safe copy: bank numbers cannot be read without it) |
| `MAIL_DRIVER`, `SMTP_*` | the SMTP account |
| `DEV_OUTBOX` | `false` (the API refuses to start in production with it on) |
| `PAYFAST_MODE` | `sandbox` (the API refuses `mock` in production) |
| `PAYFAST_MERCHANT_ID`, `PAYFAST_MERCHANT_KEY`, `PAYFAST_PASSPHRASE` | sandbox values |
| `PAYFAST_SIMULATOR` | `false` (refused in production) |
| `QUEUE_DRIVER` | `pgboss` |
| `RUN_WORKER_IN_API` | `false` if you run the worker container below, else `true` |
| `STORAGE_DRIVER` | `local` with a volume, or `s3` once an S3-compatible bucket exists |

## 4. docker-compose.yml on the server

```yaml
services:
  api:
    image: martify-api:staging
    env_file: /opt/martify/staging.env
    volumes: [ "martify-storage:/app/storage" ]
    restart: unless-stopped
  worker:
    image: martify-api:staging
    env_file: /opt/martify/staging.env
    command: ["node", "dist/worker.js"]
    restart: unless-stopped
  web:
    image: martify-web:staging
    environment: { API_UPSTREAM: "http://api:4000" }
    ports: [ "127.0.0.1:8080:80" ]   # the HTTPS proxy forwards to this port
    depends_on: [ api ]
    restart: unless-stopped
volumes:
  martify-storage:
```

## 5. First release and every release

```bash
# 1. Apply database migrations (safe to run again; never use "migrate dev" or "migrate reset" here)
docker compose run --rm api npx prisma migrate deploy
# 2. Reference data: roles, permissions, settings, notification templates (no demo data)
docker compose run --rm api node -e "require('./dist/seed').seedReference(new (require('@prisma/client').PrismaClient)()).then(()=>process.exit(0))"
# 3. Start or update
docker compose up -d
# 4. Check
curl -fsS https://staging.martify.co.za/api/v1/health
```

Demo accounts (`npm run db:seed` with demo data) may be loaded on staging for client testing, but
never on production. Their password is public in the README.

## 6. PayFast sandbox check on staging

1. In the PayFast sandbox dashboard, set a passphrase and copy it to `PAYFAST_PASSPHRASE`.
2. Place a test order. The browser goes to `sandbox.payfast.co.za`; pay with the sandbox wallet.
3. PayFast calls `https://staging.martify.co.za/api/v1/payments/payfast/itn`. The API checks the
   signature, the source address, the amount and PayFast's own confirmation before marking the order paid.
4. In the admin dashboard, Payments shows every ITN with its result (processed, duplicate or rejected and why).
5. Try a refund from the payment page. Check it in the PayFast sandbox dashboard.

## 7. Backups and logs

- Daily database backups (managed database snapshots or `pg_dump` to off-server storage), kept 30 days.
- Back up the `martify-storage` volume (vendor documents and product images) until S3 is used.
- Logs are JSON on stdout (pino). Collect them with the host's log driver; do not log request bodies.

## 8. Rollback

Re-deploy the previous image tag. Migrations only add tables and columns, so the previous image
keeps working against the newer schema. Never roll a migration back by hand on a database with real orders.
