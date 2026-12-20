# Martify API, Module 4A: money (ledger, commissions, payouts, wallet, refunds)

Base URL: `/api/v1`. New in Module 4A. Earlier endpoints are in `api-module-2.md` and `api-module-3.md`.
Sign in as before and send `Authorization: Bearer <token>`. Errors look like `{ "error": { "code", "message", "details": { "fields": {} } } }`.
Money in requests and answers is in rand (numbers with two decimals). Inside the database it is whole cents.

## 1. Who can do what

| Permission | Roles | Meaning |
|---|---|---|
| `wallet.self` | Customer | own wallet, top-ups, disputes |
| `vendor.finance` | Vendor | own wallet, commissions, payouts, refunds |
| `earnings.self` | Retail Point operator, Delivery partner | own earnings and statement |
| `finance.read` | Marketplace admin, Finance admin, Super | read every finance screen |
| `finance.manage` | Finance admin, Super | run/approve/cancel payouts, mark paid, reconcile, refunds, decide disputes |
| `commission.manage` | Finance admin, Super | change commission rules and Retail Point fees |

Finance admin also holds `returns.manage`. Run `npm run db:seed` to give existing roles the new permissions (edited roles are not overwritten).

## 2. How money moves (the ledger)

Every movement is a posting of balanced debit and credit lines (append-only, enforced by database triggers). A posting has a unique `reference`, so posting twice does nothing (safe to retry).
Wallets: CUSTOMER, VENDOR, RETAIL_POINT, DELIVERY_PARTNER, MARTIFY. Each has buckets AVAILABLE, PENDING, RESERVED. PAYFAST and BANK are external accounts.

| Event | Reference | Effect |
|---|---|---|
| Payment confirmed | `ORDER_PAID:{orderId}` | card part from PayFast and wallet part from the customer's reserved credit go to vendor PENDING (their share) and Martify PENDING (commission, delivery fee, rest) |
| PayFast fee | `PROVIDER_FEE:{id}` | Martify pays it |
| Funds released | `RELEASE:{vendorOrderId}` | after `payout.clearance_days` (7) from delivery, PENDING becomes AVAILABLE |
| Retail Point fee | `RP_FEE:{id}`, `RP_FEE_BACK:{refundId}` | R10 per collection and per return; part taken back on refund |
| Courier cost | `COURIER:{shipmentId}` | `delivery.courier_cost` (0 = off) |
| Wallet use at checkout | `WALLET_RESERVE/RELEASE:{orderId}:{n}` | reserved, released if payment fails or expires |
| Refund | `REFUND:{id}`, `REFUND_DONE:{id}` | vendor and Martify shares pay back; card part to PayFast, wallet part to customer AVAILABLE |
| Payout | `PAYOUT_RESERVE:{settlementId}`, `PAYOUT_PAID:{id}` | vendor AVAILABLE → RESERVED on approval → BANK when marked paid |
| Top-up | `TOPUP:{id}` | PayFast → customer AVAILABLE |

## 3. Customer wallet (`wallet.self`)

- `GET /wallet` balances, rules (`topUpEnabled`, `maxBalance`, `partPaymentEnabled`) and recent lines.
- `GET /wallet/statement?from=&to=` ledger lines for the customer's wallet.
- `GET /wallet/refunds` refund history.
- `GET /wallet/top-ups` top-up history.
- `POST /wallet/top-ups` `{ amount }` creates a top-up and returns the PayFast redirect. Refused with 403 ("not available yet") while `wallet.top_up_enabled` is off, and with 422 above `wallet.max_balance` (R20 000).
- Checkout: `POST /checkout/quote` now returns `wallet` (available, usable, rules). `POST /checkout` accepts `walletAmount` (rand); more than the credit available is refused (422); part-payment off is refused unless the wallet covers the whole total. A wallet-only order answers `redirect: null` and is paid at once.
- `POST /account/disputes` `{ orderNumber, parcel?, reason, ... }` opens a dispute (a support ticket).

## 4. Vendor (`vendor.finance`)

- `GET /vendor/finance/wallet`, `/statement`, `/commissions?kind=SALE|REVERSAL`, `/settlements`, `/settlements/:id`, `/refunds`.
- Every commission line explains itself: item price incl. VAT, VAT part, price excl. VAT, rule and rate, commission excl. VAT, VAT on commission, total commission.

## 5. Earnings (`earnings.self`)

- `GET /earnings` balances and recent lines, `GET /earnings/statement?from=&to=` for Retail Points and Delivery partners.

## 6. Admin finance (`/admin/finance/...`)

Read = `finance.read`, write = `finance.manage` (rules and fees: `commission.manage`).

| Endpoint | Purpose |
|---|---|
| `GET /finance/overview` | totals per wallet type, payouts waiting, refunds to watch, open disputes, last reconciliation |
| `GET /finance/wallets?type=&search=` and `/wallets/:id/statement` | wallets and statements |
| `GET /finance/ledger` | postings with lines, filter by kind/reference/date |
| `POST /finance/reconciliation/run`, `GET /finance/reconciliation` | run and list reconciliation (to the cent) |
| `GET/POST /finance/commission-rules` | list (with `history=true`, also returns categories and vendors); POST sets a new rule effective from a date (category and/or vendor override, never changes the past) |
| `GET /finance/commissions` | all commission lines |
| `GET/PUT /finance/retail-point-fees` | Retail Point fee records and the R10 amounts |
| `GET/POST /finance/payout-runs`, `GET /finance/payout-runs/:id` | list, create (also done weekly by the job), detail |
| `POST /finance/payout-runs/:id/approve` | reserve the money for every CREATED settlement |
| `POST /finance/payout-runs/:id/cancel` | cancel an unapproved run |
| `POST /finance/settlements/:id/paid` `{ reference }` | mark paid with the bank reference |
| `GET /finance/settlements` | all settlements |
| `GET/POST /finance/refunds`, `POST /finance/refunds/:id/retry` | list, manual refund, retry a failed one |
| `GET /finance/disputes`, `POST /finance/disputes/:id/decide` | disputes and decisions (go through the same refund code, audited) |

Settlement status: CREATED (waiting approval), APPROVED, PAID, CARRIED_OVER (below R100 or net ≤ 0, rolls to next week), ON_HOLD (bank details not verified), CANCELLED. A refund after a payout is recovered from the vendor's next payout.

## 7. Refunds and returns

- A return that is received creates its refund automatically (`refund` object on every return in the Module 3 return endpoints). Partial refunds are allowed; refunds can never exceed what was paid per item, parcel or order.
- Coupon share sits inside the goods amount; delivery fee is refunded in proportion to the goods (change of mind only when `returns.refund_delivery_on_change_of_mind` is on).
- Destination: `returns.refund_destination` ORIGINAL (card part back to PayFast, wallet part back to wallet) or WALLET. Payments older than `returns.card_refund_days` (180) always go to the wallet.
- Refund credit to the wallet is always allowed, also while top-ups are off.
- Commission and Retail Point fee are reversed in proportion; stock goes back when the item is restocked; the vendor gets a notice.
- Return windows: `returns.change_of_mind_days` (7), `returns.faulty_months` (6), per-product returnable flag.

## 8. Settings (admin-editable, Settings screen)

`payout.clearance_days` 7, `payout.minimum` 100, `payout.run_weekday` 5, `commission.default_rate`, `commission.vendor_monthly_fee` 0, `delivery.courier_cost` 0, `returns.refund_destination`, `returns.refund_delivery_on_change_of_mind`, `returns.card_refund_days`, `wallet.top_up_enabled` (off), `wallet.max_balance` 20000, `wallet.part_payment_enabled` on, `retailpoint.fee_*` as in Module 3. `commission.category_rates` only fills the starting rules at seed time; after that rules in the table decide.

## 9. Background jobs (pg-boss)

`finance.release-funds` hourly, `finance.weekly-payout` daily 06:00 (acts only on the run weekday), `finance.reconcile` daily 03:30.
