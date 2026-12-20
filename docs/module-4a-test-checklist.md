# Module 4A test checklist

Manual tests for money: ledger, commissions, payouts, customer wallet, returns and refunds. Run the API (`npm run dev`) and the frontend (`npm run dev` in frontend/). Endpoints are in `api-module-4a.md`.
Mark each line Pass or Fail, with a note for every Fail. All passwords `Martify#Test2026`; staff get an email code at `http://localhost:4000/api/v1/dev/outbox?to=<email>`.

Accounts: customer@, vendor.ubuntu@ (VAT), vendor.coastal@, finance.admin@, marketplace.admin@, superadmin@, retailpoint.rosebank@, driver@ (all @martify.test).

Steps first: `npm install`, `npx prisma migrate deploy` (two new migrations), `npm run db:seed`, restart the API.
Demo data: orders MTF-26-DEMO03, DEMO04, DEMO05, a refunded return RET-26-DEMO01, a R50 goodwill wallet credit for customer@.

## Automated part (must pass first)
- [ ] `npm test` in backend/ passes (202 tests).
- [ ] `npx tsc --noEmit -p tsconfig.build.json` has no errors.
- [ ] `npm run lint` and `npm run build` in frontend/ pass.

## 1. Ledger and reconciliation
- [ ] Finance admin: Finance Dashboard shows wallets per type. Click **Run reconciliation**: result "Balanced", every check to the cent.
- [ ] Ledger screen: pick a posting, debits equal credits.
- [ ] Try to change a ledger line in the database (psql UPDATE): refused by the database.
- [ ] Pay an order, then replay the PayFast ITN: no second posting.

## 2. Commissions
- [ ] Commission Rules: Electronics 6%, Fashion 15%, Tools 10%, Furniture 12% are listed.
- [ ] Add a vendor override with a future date: past orders keep the old rate; history tab shows both.
- [ ] Vendor Commissions: each line shows price, VAT, commission excl. VAT, VAT on commission, total. Non-VAT vendor (vendor.karoo@) shows no VAT split.
- [ ] No monthly fee anywhere.

## 3. Payouts
- [ ] Payouts, **Create run**: only orders delivered 7+ days ago are included; vendor under R100 is CARRIED_OVER; vendor without verified bank is ON_HOLD.
- [ ] **Approve**: vendor wallet Available drops, Reserved rises.
- [ ] **Mark paid** with a bank reference (at least 3 characters): status PAID, Reserved goes to zero; vendor sees it under Payouts.
- [ ] Cancel an unapproved run: nothing changes in the wallets.
- [ ] Refund an order after payout: the amount is taken from the vendor's next payout.

## 4. Customer wallet
- [ ] customer@: Wallet shows R50.00 available and the statement.
- [ ] Top-up screen says "Top-ups are not available yet"; `POST /wallet/top-ups` is refused with 403.
- [ ] As finance/super admin switch `wallet.top_up_enabled` on: a top-up of R100 works through the mock PayFast; above R20 000 is refused; switch off again: refused again.
- [ ] Checkout: tick "Use wallet credit", pay the rest by card; order paid, wallet reduced. Cancel the card payment: wallet credit comes back.
- [ ] Wallet covers the full total: no PayFast step, order is paid at once.

## 5. Returns and refunds
- [ ] Customer requests a return (7 days change of mind / 6 months faulty). A product marked not returnable is refused. After the window: refused.
- [ ] Retail Point/warehouse receives it, marks restock: stock goes back, refund created, customer gets email, vendor gets notice.
- [ ] Refund amount = item price minus coupon share, plus delivery share when allowed. Partial return refunds only that item.
- [ ] Try to refund more than paid (Admin Refunds, manual): refused.
- [ ] Commission reversal appears in Vendor Commissions (kind REVERSAL); Retail Point earnings show the part-reversed fee.
- [ ] Refund to ORIGINAL puts the card part against PayFast and the wallet part into the wallet; set `returns.refund_destination` to WALLET and repeat: all to wallet.

## 6. Disputes
- [ ] Customer: Refund history, **Dispute** on an order: a ticket and a dispute appear for finance.
- [ ] Finance: Refunds & Disputes, decide with a refund amount: the refund uses the same engine and shows in the audit log.

## 7. Roles
- [ ] Customer cannot open `/admin/finance` or `/vendor/wallet`; vendor sees only own money; marketplace admin can read but not approve payouts; Retail Point and driver see only own earnings.
- [ ] Phone size (390 px): wallet, payouts and refund pages readable, tables scroll.

## Not covered (Module 4B or outside)
Live PayFast refunds, real bank payouts, reports/exports, data retention, backups.
