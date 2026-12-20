# Martify API (Modules 1 to 3)

Module 1: foundation, users and catalogue. Module 2: cart, checkout, orders, PayFast payments, invoices,
promotions, support, reviews and sales reports. Module 3: warehouses and stock ledger, vendor inbound shipments,
stock transfers, pick and pack, distribution centres, Retail Points (one-time collection codes), Shipday delivery
(mock by default), driver tasks, returns logistics and inventory reports.

Node.js 20+, TypeScript, Express 5, PostgreSQL 17 with Prisma migrations.

## Run on Windows (PowerShell)

1. Start a local PostgreSQL (pick one):
   - Docker Desktop: `docker compose up -d db` (from the repo root), or
   - No Docker: `cd backend; npm run db:local` (runs PostgreSQL 17 from npm in `backend/.local-pg`; leave that window open).
2. In a second window:
   ```powershell
   cd backend
   npm install
   Copy-Item .env.example .env      # then set JWT_SECRET to a long random string
   npx prisma migrate deploy        # also after pulling Module 2: adds the order, payment and promotion tables
   npm run db:seed                  # safe to run again: adds what is missing, keeps your data
   npm run dev                      # http://localhost:4000/api/v1
   ```
3. Frontend: `cd frontend; npm install; npm run dev` (Vite proxies /api and /files to port 4000).

Updating an existing local copy to Module 2: stop the API, then `npm install`, `npx prisma migrate deploy` and
`npm run db:seed`. Your existing `.env` keeps working: every new variable has a safe local default.

Updating an existing local copy to Module 3 (stop the API first; this only touches your local `martify_dev` database):

```powershell
cd backend
npm install
npx prisma migrate deploy        # applies 20261219200000_module3_logistics
npm run db:seed                  # adds the warehouse staff, bins, extra stock, nine distribution centres and demo parcels
```

Module 3 sample data: order `MTF-26-DEMO01` waits at the Rosebank Retail Point (collection code `123456`) and
`MTF-26-DEMO02` is packed with a mock courier task. Move mock deliveries as an administrator with
`POST /api/v1/admin/logistics/simulator/shipments/<id>/advance`. The checklist is `docs/module-3-test-checklist.md`.

Tests: `npm test` (starts its own throwaway PostgreSQL on port 5544; never touches your database).
End-to-end smoke check against a running stack (API, plus Vite if you use port 5173):
`node scripts/e2e-smoke.mjs http://localhost:5173/api/v1` (or `http://localhost:4000/api/v1`). It needs `DEV_OUTBOX=true`, `PAYFAST_MODE=mock` and `SHIPDAY_MODE=mock`; for the webhook checks start the API with `SHIPDAY_WEBHOOK_SECRET=<x>` and run the script with the same value. Restart the API between two runs (the login limiter counts attempts).
Reset demo data: `npm run db:reset` (asks Prisma to drop and re-seed the local database).

## Paying locally (no PayFast account needed)

With `PAYFAST_MODE=mock` (the default) checkout sends the browser to a local mock payment page
(`/api/v1/dev/payfast/pay`) with three buttons: Pay now, Payment fails and Cancel. Each button sends a signed
ITN through the same server checks as a real PayFast notification, then returns to the storefront's
`/payment/result` page. The order is paid only by that server-side ITN, never by the return page.

To test the ITN checks by hand, set `PAYFAST_SIMULATOR=true` and call `POST /api/v1/dev/payfast/itn` with
`{ "reference": "PAY-…", "status": "COMPLETE" }` (add `"badSignature": true`, a different `"amount"`, or send it
twice to see the rejections and the duplicate handling).

PayFast sandbox: set `PAYFAST_MODE=sandbox`, the sandbox merchant id, key and passphrase, and an `API_PUBLIC_URL`
that PayFast can reach (staging, or a tunnel). See `docs/staging-deployment.md`.

## Environment variables

All variables are in `.env.example`. New in Module 2:

| Variable | Default | Meaning |
| --- | --- | --- |
| `API_PUBLIC_URL` | `http://localhost:4000` | Public base URL of this API. PayFast sends the ITN to `API_PUBLIC_URL/api/v1/payments/payfast/itn`. |
| `PAYFAST_MODE` | `mock` | `mock` (local only, refused in production), `sandbox` or `live`. |
| `PAYFAST_MERCHANT_ID` | empty | PayFast merchant id (required for sandbox and live). |
| `PAYFAST_MERCHANT_KEY` | empty | PayFast merchant key (required for sandbox and live). |
| `PAYFAST_PASSPHRASE` | empty | Passphrase set in the PayFast dashboard; used for every signature. |
| `PAYFAST_VALID_HOSTS` | `www.payfast.co.za,sandbox.payfast.co.za,w1w.payfast.co.za,w2w.payfast.co.za` | ITNs must come from an address of these hosts (sandbox and live). |
| `PAYFAST_SIMULATOR` | `false` | `true` enables `POST /api/v1/dev/payfast/itn` (refused in production). |

Never put real PayFast values in `.env.example` or in code. Use the server's environment.

New in Module 3:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SHIPDAY_MODE` | `mock` | `mock` keeps deliveries inside Martify (refused in production); `live` sends tasks to Shipday and needs the key and the webhook secret. |
| `SHIPDAY_API_KEY` | empty | Shipday API key (live only). |
| `SHIPDAY_API_URL` | `https://api.shipday.com` | Shipday API address. |
| `SHIPDAY_WEBHOOK_SECRET` | empty | Secret Shipday sends in the `token` header to `API_PUBLIC_URL/api/v1/webhooks/shipday`. Without it the webhook answers 503. |
| `SHIPDAY_SIMULATOR` | `true` | Lets administrators move mock deliveries (mock mode only; refused in production). |

Money rules (VAT rate, delivery weight bands, free-delivery threshold, Retail Point fee and weight limit, commission,
coupon limits, stock hold time) are not environment variables: they are in the settings table and edited in the
admin dashboard (Settings). Placeholder values are used until Martin confirms the real figures.

## Seeded test accounts (all fake, password `Martify#Test2026`)

| Role | Email |
| --- | --- |
| Super Admin | superadmin@martify.test |
| Marketplace Admin | marketplace.admin@martify.test |
| Finance Admin | finance.admin@martify.test |
| Warehouse Manager (WH-GP-01) | warehouse.gp@martify.test (other provinces: warehouse.kzn, .wc, .ec, .fs, .lp, .mp, .nw, .nc) |
| Warehouse picker / receiver (Gauteng) | picker.gp@martify.test, receiver.gp@martify.test |
| Warehouse picker / receiver (KwaZulu-Natal) | picker.kzn@martify.test, receiver.kzn@martify.test |
| DC Manager (KwaZulu-Natal, DC-KZN-01) | dc.kzn@martify.test |
| Retail Point Operator (RP-KZN-0001) | retailpoint.umhlanga@martify.test |
| DC Manager (DC-GP-01) | dc.gp@martify.test |
| Retail Point Operator (RP-GP-0001) | retailpoint.rosebank@martify.test |
| Vendor, approved, VAT registered (Ubuntu Home & Tech) | vendor.ubuntu@martify.test |
| Vendor, approved, not VAT registered (Karoo Craft Co.) | vendor.karoo@martify.test |
| Vendor, approved, VAT registered, warehouse stock (Coastal Office Supply) | vendor.coastal@martify.test |
| Vendor, pending (Kiln & Meadow) | vendor.kiln@martify.test |
| Vendor, suspended (Tanner & Oak) | vendor.tanner@martify.test |
| Delivery Partner | driver@martify.test |
| Customer (three delivery addresses) | customer@martify.test |

Staff sign in at `/staff/login`; every staff sign-in needs a 6-digit code sent by email. With `MAIL_DRIVER=console` the code is printed in the API console and listed at `GET /api/v1/dev/outbox` (only when `DEV_OUTBOX=true`, refused in production).

### Seed data

- 14 categories with subcategories, 9 provincial warehouses (WH-GP-01 … WH-NC-01), all commercial settings with the recommended defaults, 15 notification templates.
- 26 products: 21 live (15 Ubuntu, 3 Karoo, 3 Coastal), 1 pending review, 1 draft, 3 hidden because their vendor is suspended.
  A three-vendor cart: Fluted Stoneware Vase (Ubuntu), Rooibos Linen Tea Towels (Karoo), Spin Mop and Bucket Set (Coastal).
  Low stock for testing: Hardwood Garden Trowel (3 left), Clear Packing Tape (2 in the Gauteng warehouse).
- Coupons: `WELCOME10` (10%, max R200, min R300, once per customer), `SAVE50` (R50 off R500), `UBUNTU15` (Ubuntu items, vendor pays),
  `KAROO20` (Karoo items, cost shared 50/50), `EXPIRED5` (expired).
- Promotions: Today's Deals (Waffle Organic Cotton Throw), One Day Only (Braai Tool Set, 20 units; restarted by the next seed after it ends),
  Special Offer (Karoo's potjie pot, vendor funded).
- 5 Retail Points (Gauteng ×2, KwaZulu-Natal, Western Cape, and one inactive in the Free State). All addresses are test locations.
- Delivery weight bands: placeholder values in Settings (`delivery.weight_bands`).

## Documents

- `docs/api-module-2.md`: every Module 2 endpoint (request, response, errors, who can call it).
- `docs/api-module-3.md`: every Module 3 endpoint, how an order moves through the network, collection codes and the Shipday webhook.
- `docs/module-3-test-checklist.md`: manual tests for Module 3.
- `docs/staging-deployment.md`: Docker images, environment, migrations and the PayFast sandbox check on staging.
- `docs/shipday-api-check.md`: what the Shipday API offers for Module 3 and what to confirm on the real account.
- `docs/module-1-test-checklist.md`: manual checks before the Module 1 demo.

## Layout

- `src/modules/*` feature routes (auth, catalogue, vendor, admin, account, ops, public, commerce, dev)
- `src/modules/logistics/*` Module 3: warehouse, stock ledger, picking, distribution centres, Retail Points, returns, Shipday adapter (`shipday/`), driver and webhook routes.
- `src/modules/commerce/*` Module 2: pricing (pure money rules, in cents), checkout, stock reservation, order status engine,
  PayFast (signature, ITN checks, refunds), invoices (PDF), promotions and coupons, reports, privacy tools, and their routes
- `src/modules/admin/commerce.ts` admin orders, payments, refunds, coupons, promotions, reviews, support, templates, Retail Points, reports, privacy
- `src/lib/router.ts` every route must declare its access policy (public, own-session, or a permission)
- `src/rbac/permissions.ts` the nine roles and their permissions (copied to the database by the seed; editable by the Super Admin)
- `src/services/*` email (console/SMTP), SMS (mock), storage (local disk; S3 stub), job queue (pg-boss), settings, audit log, notifications
- `src/jobs/*` scheduled jobs: never-used account clean-up (02:30), unpaid order expiry (every minute), account deletion requests (02:45), Retail Point reminders and expired-hold flags (hourly), retry of delivery tasks that did not reach the provider (every 5 minutes)
- `Dockerfile`, `.github/workflows/ci.yml` image and CI (typecheck, tests, image build)

## Module 4B: reports, security, retention, integrations, backup

Updating an existing local copy (stop the API and worker on port 4000 first: Windows locks the Prisma engine file during `generate`):

```powershell
cd backend
npm install
npx prisma generate
npx prisma migrate deploy        # applies 20261221090000_module4b_retention_integrations
npm run db:seed                  # new permissions, demo orders in six provinces, relabelled commission entries
npm run dev
```

Docs: `docs/api-module-4b.md`, `docs/module-4b-test-checklist.md`, and the manuals in `../docs/manuals/` (administrator, customer, vendor, Retail Point, warehouse, DC, delivery partner, finance, training, backup and launch, owner handover).
Backups: `npm run backup`, `npm run restore -- --from <folder> --db martify_restore_test`, `npm run restore:verify` (needs `pg_dump`/`pg_restore` 17+; see the backup guide).
The never-used-accounts clean-up starts in preview mode (`retention.unused_accounts_dry_run`).
