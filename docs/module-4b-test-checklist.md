# Module 4B test checklist

Manual tests for reports, security, retention, the integrations page and backups. Endpoints are in `api-module-4b.md`.
Mark each line Pass or Fail, with a note for every Fail. All passwords `Martify#Test2026`; staff get an email code at `http://localhost:4000/api/v1/dev/outbox?to=<email>`.

Accounts (all @martify.test): superadmin@, finance.admin@, marketplace.admin@, vendor.ubuntu@, vendor.karoo@, vendor.coastal@, customer@, dc.gp@, retailpoint.rosebank@, driver@.

Steps first (stop the API and worker on port 4000 before the first command, because Windows locks the Prisma engine file):
`npm install`, `npx prisma generate`, `npx prisma migrate deploy` (new migration 20261221090000), `npm run db:seed`, restart. In frontend: `npm install` (nothing new needed, safe to run).
Demo data: orders MTF-26-DEMO03 to DEMO13 over the last two months in six provinces, partial refunds, return RET-26-DEMO01.

## Automated part (must pass first)
- [ ] `npm test` in backend/ passes (243 tests).
- [ ] `npx tsc --noEmit -p tsconfig.build.json` has no errors.
- [ ] `npm run lint` and `npm run build` in frontend/ pass.

## 0. The six fixes from 4A testing
- [ ] Finance, Payouts, create a run: columns Gross sales, Commission, Refunds and recoveries, Net payout. For each row, gross minus commission minus refunds equals net (Ubuntu: R15 630.00 − R989.16 − R3 457.87 = R11 182.97).
- [ ] Vendor (vendor.ubuntu@), Payouts, Statement: same numbers in words ("Minus commission", "Minus refunds and recoveries", "Equals net payout").
- [ ] Customer with wallet credit, checkout, tick "Use my Martify wallet": summary shows "Martify wallet −R699.50", button says "Pay R1 699.50 with PayFast" (not the full total). Wallet covers everything: button says "Pay with wallet".
- [ ] Payouts, approve the run, **Mark paid** with an empty or 2-letter reference: the box stays open with the error under the field. With 3+ letters: PAID.
- [ ] Payouts, **Approve run** first shows "approve R… for N vendors", then needs a second click.
- [ ] Commission Rules, Commission entries: label like "Electronics rate from 01 Jan 2020"; "Default rate" only for a category with no rule.
- [ ] Admin Refunds: dates read "20 Dec 2026".
- [ ] dc.gp@: new menu item **Returns & Refunds**, read-only list.

## 1. Reports
- [ ] Business Reports (finance, marketplace, super): each of the 11 reports opens, shows a green "The totals agree" box.
- [ ] Change the From and To dates: numbers change; From after To shows an error.
- [ ] Press **CSV** and **Excel**: files download and open; totals equal the screen.
- [ ] Put `=1+1` as a product name (as vendor), run Stock value, export: the cell shows the text `=1+1`, not a result.
- [ ] Vendor Business Reports: only own vendor's figures; vendor.coastal@ sees R0.00 sales it does not have.
- [ ] Dashboard and Finance Dashboard show business figures with a date range (net sales, orders, vendors, customers, Retail Points, stock, shipments, returns, settlements, Martify revenue).
- [ ] Wallet, Vendor Wallet and Earnings screens: CSV/Excel statement buttons work; the closing balance equals the wallet balance.

## 2. Security
- [ ] Sign in with a wrong password 11 times: a plain message "Too many sign-in attempts. Please wait 15 minutes..." (restart the API to clear).
- [ ] Open `http://localhost:4000/api/v1/nothing`: plain "That page or endpoint does not exist." with no stack trace.
- [ ] Response headers (browser dev tools, Network): `Content-Security-Policy`, `X-Content-Type-Options`, no `X-Powered-By`.
- [ ] Vendor onboarding: upload a `.exe` renamed to `.pdf`: refused.
- [ ] Vendor bank details: the page shows only the last 4 digits; in psql the column holds scrambled text.
- [ ] Finance admin: manual adjustment (API only, see doc) needs a reason of 10+ letters; System Audit Logs shows it.
- [ ] Audit logs list refund, payout approval, mark paid, commission change, setting change, report export.

## 3. Retention and privacy
- [ ] Data Retention page: 5 years, 6 months, "Test mode". **Preview what would be removed** lists accounts (emails like a***@x.com) and deletes none.
- [ ] Try `DELETE FROM orders` in psql on a recent order: refused with "Order and financial records must be kept for 5 years".
- [ ] Customer, Profile: download my data (includes wallet). Delete my account with wallet credit: the box asks you to confirm the credit is lost; without the tick the button stays off.
- [ ] After the waiting period the account shows "Deleted customer", orders stay without contact details.
- [ ] Only when happy with the preview lists: Commercial Settings, retention, switch "only list them, do not delete" off.

## 4. API integrations
- [ ] Connections tab: PayFast and Shipday show mode, notification address, masked keys, never a full secret.
- [ ] Send a Shipday webhook with a wrong `token` header: shows under Webhook events as "Refused".
- [ ] API keys tab (super): **Generate API key**, copy it once; `GET /api/v1/integrations/ping` with `X-API-Key` answers ok; **Revoke**: ping answers 401.
- [ ] Finance admin sees the page but has no Generate or Revoke buttons.

## 5. Backup and restore (separate test database only)
- [ ] `npm run backup` creates `backups/martify-backup-...` with database.dump, files.tar.gz, manifest.json, checksums.sha256.
- [ ] `./scripts/restore.sh <folder>` (or `.\scripts\restore.ps1 -From <folder>`): ends with "VERIFY PASSED: the restored copy matches the backup" and "Ledger reconciliation ... OK".
- [ ] Restoring into the working database name is refused.
- [ ] Delete a row in the restored copy, run verify again: "VERIFY FAILED" naming the table.

## 6. Roles and phone
- [ ] Customer cannot open `/admin/reports/all`, `/admin/integrations`, `/admin/retention`.
- [ ] Phone size (390 px): reports, retention, integrations and payouts pages scroll without cutting content.

## Not covered
Live PayFast and Shipday, real email/SMS, real bank payouts, the PowerShell scripts on Windows (written, not run in the build container), camera scanning, deployment.
