# Martify API (Module 1: foundation, users and catalogue)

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
   npx prisma migrate deploy
   npm run db:seed
   npm run dev                      # http://localhost:4000/api/v1
   ```
3. Frontend: `cd frontend; npm install; npm run dev` (Vite proxies /api and /files to port 4000).

Tests: `npm test` (starts its own throwaway PostgreSQL on port 5544). End-to-end smoke check against a running stack: `node scripts/e2e-smoke.mjs http://localhost:5173/api/v1`.
Reset demo data: `npm run db:reset` (asks Prisma to drop and re-seed the local database).

## Seeded test accounts (all fake, password `Martify#Test2026`)

| Role | Email |
| --- | --- |
| Super Admin | superadmin@martify.test |
| Marketplace Admin | marketplace.admin@martify.test |
| Finance Admin | finance.admin@martify.test |
| Warehouse Manager (WH-GP-01) | warehouse.gp@martify.test |
| DC Manager (DC-GP-01) | dc.gp@martify.test |
| Retail Point Operator (RP-GP-0001) | retailpoint.rosebank@martify.test |
| Vendor, approved (Ubuntu Home & Tech) | vendor.ubuntu@martify.test |
| Vendor, pending (Kiln & Meadow) | vendor.kiln@martify.test |
| Vendor, suspended (Tanner & Oak) | vendor.tanner@martify.test |
| Delivery Partner | driver@martify.test |
| Customer | customer@martify.test |

Staff sign in at `/staff/login`; every staff sign-in needs a 6-digit code sent by email. With `MAIL_DRIVER=console` the code is printed in the API console and listed at `GET /api/v1/dev/outbox` (only when `DEV_OUTBOX=true`, refused in production).

Seed: 14 categories with subcategories, 9 provincial warehouses (WH-GP-01 … WH-NC-01), 20 products (15 live, 1 pending review, 1 draft, 3 hidden because their vendor is suspended), all commercial settings with the recommended defaults.

## Layout

- `src/modules/*` feature routes (auth, catalogue, vendor, admin, account, ops, public)
- `src/lib/router.ts` every route must declare its access policy (public, own-session, or a permission)
- `src/rbac/permissions.ts` the nine roles and their permissions (copied to the database by the seed; editable by the Super Admin)
- `src/services/*` email (console/SMTP), SMS (mock), storage (local disk; S3 stub), job queue (pg-boss), settings, audit log
- `src/jobs/*` scheduled jobs (never-used account clean-up, daily 02:30 SAST)
