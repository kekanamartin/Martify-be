# Martify API, Module 4B: reports, security, retention, integrations, backup

Base URL: `/api/v1`. Earlier modules: `api-module-2.md`, `api-module-3.md`, `api-module-4a.md`.
Sign in as before and send `Authorization: Bearer <token>`. Errors look like `{ "error": { "code", "message", "details": { "fields": {} } } }`.
Money in answers is in rand. Inside the database it is whole cents. Dates in answers are South African time (SAST).
An unexpected server error answers `500` with `{ "error": { "code": "server_error", "message": "Something went wrong on our side...", "requestId": "..." } }`; the same `requestId` is in the server log.

## 1. New permissions

| Permission | Roles | Meaning |
|---|---|---|
| `integrations.read` | Marketplace admin, Finance admin, Super | see the API integrations page (keys stay masked) |
| `integrations.manage` | Super | create and revoke API keys, retry failed webhook handling |
| `reports.read`, `finance.read` | (4A) | open business reports and the figures |
| `privacy.manage` | Marketplace admin, Super | retention screen and its preview |

Run `npm run db:seed` after updating so existing roles receive them (roles an administrator edited are not overwritten).

## 2. Reports (`/admin/reports/view`, `/vendor/reports/view`)

Query for every report: `from=YYYY-MM-DD`, `to=YYYY-MM-DD` (South African days, both included), `format=json|csv|xlsx`. Default: json.

- `GET /admin/reports/view` list of reports (`key`, `title`, `description`, `group`).
- `GET /admin/reports/view/:key` run one report. Needs `reports.read` or `finance.read`.
- `GET /vendor/reports/view` and `/vendor/reports/view/:key`: a vendor's own sales, commission, stock and refund reports. The vendor is taken from the sign-in, never from the request.
- `GET /admin/finance/summary?from=&to=` the figures for the dashboards (`finance.read`): net sales, refunds, paid orders, active vendors, customers, new customers, Retail Points, warehouse units and value, shipments in progress, returns waiting, settlements waiting/paid, Martify revenue.

Report keys (admin): `sales-by-vendor`, `sales-by-province`, `sales-by-category`, `sales-by-warehouse`, `sales-by-retail-point`, `stock-value`, `commissions`, `delivery-costs`, `returns-refunds`, `payment-reconciliation`, `marketplace-profit`.
Vendors may run: `sales-by-category`, `sales-by-province`, `stock-value`, `commissions`, `returns-refunds` (own data only).

JSON answer: `{ key, title, description, from, to, columns[], rows[], totals{}, checks[{ label, ok }], allChecksPass, madeAt }`.
Every report proves itself: `checks` recompute the same total a second way (commission records, the ledger, paid refunds) and `allChecksPass` must be true.
Counting rules: a sale counts when its parcel is delivered (commission entry date); a refund counts when it is paid (`completedAt`).

CSV and Excel downloads send `Content-Disposition: attachment`. Text cells that start with `=`, `+`, `-`, `@`, a tab or a return get a leading apostrophe, so a spreadsheet never runs them as a formula. Numbers are real numeric cells. Each export is written to the audit log (`report.export`).

Statement downloads (own wallet only): `GET /wallet/statement/export`, `GET /vendor/finance/statement/export`, `GET /earnings/statement/export` with `format=csv|xlsx`, `from`, `to`.

## 3. Money actions

- `POST /admin/finance/adjustments` (`finance.manage`): `{ walletId, bucket: AVAILABLE|PENDING|RESERVED, direction: CREDIT|DEBIT, amount, reason (10+ characters) }`. Posts a balanced entry against the Martify wallet (reference `ADJ:<uuid>`), refuses to take a wallet below zero, writes audit `wallet.manual_adjustment`.
- Audit entries exist for: refund created, paid and retried (`refund.create`, `refund.paid`, `refund.retry`, `payment.refund`), payout run created, approved, cancelled and marked paid (`payout.*`), commission rule change (`commission.rule`), setting change (`setting.update`), manual adjustment, reconciliation, dispute decision, report export, integration retry, API key create and revoke.
- `GET /dc/returns` (`dc.portal`): read-only list of returns and refund status for parcels the signed-in distribution centre handled.

## 4. Data retention and privacy

- Orders, order items, vendor orders, payments, refunds, invoices, settlements, commission entries, wallet top-ups and payout runs are kept for `retention.financial_records_years` (5). A database trigger (`refuse_early_financial_delete`) refuses to delete a younger row, whatever screen or script asks. Only a deliberate purge job after the period may set `martify.allow_financial_delete = 'on'` inside its own transaction.
- Never-used accounts: customer-only accounts that never signed in and have no order, top-up or wallet entry are removed after `retention.unused_account_months` (6). The nightly job `accounts.delete-unused` follows `retention.unused_accounts_dry_run` (default **on**: it only writes down what it would remove). Every run, dry or real, is saved in `retention_runs` with masked emails.
- `GET /admin/privacy/retention` (`privacy.manage`): the rules and the last 20 runs.
- `POST /admin/privacy/unused-accounts/preview` (`privacy.manage`): always a dry run; answer `{ id, found, items[] }`; nothing is deleted.
- `GET /account/data-export` (customer): JSON download of profile, addresses, orders with payments, refunds and invoices, reviews, support tickets, notifications, sign-in sessions, wallet and statement, top-ups and disputes.
- `GET /account/delete-request` now also returns `wallet: { available }`. `POST /account/delete-request` needs `password` and, when wallet credit is left, `acknowledgeWallet: true` (the credit cannot be paid out as cash and is lost). After the waiting period (`retention.deletion_grace_days`, 7) the account's personal details are removed. Order, payment, invoice and wallet records stay for the retention years without contact details.

## 5. API integrations (`/admin/integrations/...`)

- `GET /status` (`integrations.read`): PayFast, Shipday, email, SMS, file storage: mode, status, last event, problems in 7 days, notification address, masked keys. Secrets show as `Set (hidden)`; ids and keys show only their first 2 and last 4 characters.
- `GET /events?provider=PAYFAST|SHIPDAY&status=RECEIVED|PROCESSED|IGNORED|REJECTED|FAILED&from=&to=&q=&limit=` (`integrations.read`): one list of PayFast notifications (`payment_notifications`), Shipday events (`shipment_webhook_events`) and the refused or failed calls logged in `integration_logs`. Saved messages have secret fields replaced by `[hidden]`.
- `POST /logs/:id/retry` (`integrations.manage`): handles a stored **failed Shipday** event again. Safe because the parcel status engine ignores a move that no longer fits and duplicate events are recognised. PayFast entries are refused with an explanation: money moves only from a notification PayFast signed, and PayFast resends by itself. Audit `integration.retry`.
- `GET /clients` (`integrations.read`), `POST /clients` (`integrations.manage`, `{ name, scopes[] }`), `DELETE /clients/:id` (revoke). The key looks like `mfy_<8 hex>_<40 hex>`, is shown **once** in the create answer and only its SHA-256 hash is stored.
- `GET /api/v1/integrations/ping` with header `X-API-Key: <key>` (or `Authorization: Bearer mfy_...`): answers `{ ok, name, scopes }` for a live key, `401` otherwise, and updates "last used". Scopes today: `orders:read`, `inventory:write`, `shipments:write`, `reports:read`. Only `ping` accepts keys in this release.
- The Shipday webhook (`POST /webhooks/shipday`) now logs refused calls (wrong token, unreadable body) and failed handling, keeping the message for retry.

## 6. Security measures

| Area | What is done |
|---|---|
| Rate limits | sign-in 10 per 15 min per address and email; 2FA codes 10 per 15 min; code requests 10 per 15 min; password reset 5 per hour; wallet top-up 10 per 10 min; collection code 40 per 10 min; checkout 20 per 10 min; coupons 30 per 10 min; tracking 20 per 15 min. Over the limit: `429` with a plain sentence. |
| Validation | every body, query and parameter goes through a zod schema; unknown routes give a plain 404. |
| Headers and CORS | helmet with a content security policy, HSTS in production, referrer and permissions policies, no `X-Powered-By`; CORS only for `CORS_ORIGINS` (a `*` is refused at start-up; production needs https). |
| Cross-site requests | state-changing requests from an origin that is not allowed answer `403` (the app uses Bearer tokens, not cookies, so classic CSRF does not apply; the origin check covers it anyway). |
| Uploads | type, size and the file's real first bytes (PDF, JPEG, PNG, WebP) are checked; a wrong type is refused and removed. |
| Errors | no stack traces or internal ids; every unexpected error is logged with its `requestId`. |
| Encryption | bank account numbers are encrypted in the database and private uploaded documents (company papers, ID copies) are encrypted on disk (AES-256-GCM, key `DATA_ENCRYPTION_KEY`). Martify stores no separate ID-number field today; if one is added it must use the same `encrypt()` helper; the screen and API show masked values (`••••1234`). Key change: put the old key in `DATA_ENCRYPTION_KEY_PREVIOUS`. |

## 7. Database

Migration `20261221090000_module4b_retention_integrations`: tables `retention_runs`, `api_clients`, `integration_logs`, and the delete-protection trigger. New setting: `retention.unused_accounts_dry_run`.

## 8. Backup and restore (scripts, not endpoints)

`npm run backup`, `npm run restore -- --from <folder> --db <test database>`, `npm run restore:verify -- ...`; wrappers `scripts/backup.sh|ps1`, `scripts/restore.sh|ps1`. See `docs/manuals/backup-restore-and-launch.md`.
