# Martify administrator manual

For the Super Admin, Marketplace Admin and Finance Admin. All screens are under **Admin Control** (`/admin`). Times are South African time. Money is in rand.

## 1. Who can do what

| Role | Can | Cannot |
|---|---|---|
| Super Admin | everything, including staff, settings, API keys, manual money adjustments | nothing is hidden |
| Marketplace Admin | products, vendors, orders, returns, logistics, reports, data retention, read finance and integrations | change commercial settings, approve payouts, create API keys |
| Finance Admin | payments, refunds, ledger, commissions, payouts, settings, reports, read integrations | approve vendors, manage products |

Staff sign in with a password and an emailed code. Create and change staff under **Staff & Permissions**.

## 2. Daily routine
1. **Dashboard Overview**: business figures for a date range (net sales, paid orders, vendors, customers, Retail Points, stock, shipments, returns waiting, vendor payouts, Martify revenue).
2. **Products & Approvals** and **Vendors**: approve new vendors and products.
3. **Orders**, **Returns**, **Shipments**: look for parcels that are late or stuck.
4. **Customer Support**: answer tickets.
5. **Refunds & Disputes**: decide disputes and check refunds that failed.

## 3. Weekly: payouts (Finance)
1. **Payouts**, **Create payout run**. Only money released 7 days after delivery is included, from R100, for vendors with a verified bank account.
2. Read the table. For every vendor: *Gross sales − Commission − Refunds and recoveries = Net payout*. A vendor on hold has no verified bank account. A vendor carried over is below the minimum.
3. **Approve run**. A box shows the total and the number of vendors. Press **Approve run** again. The money is set aside.
4. Pay the vendors by bank transfer using your bank. Then press **Mark paid** on each statement and type the bank reference (at least 3 characters). The box stays open with a message if the reference is empty.
5. A run waiting for review can be cancelled. Nothing moves until it is approved.

## 4. Reports
**Business Reports** has 11 reports: sales by vendor, province, category, warehouse and Retail Point; stock value; commissions; delivery costs; returns and refunds; payment reconciliation; marketplace profit.
- Choose the report and dates. A green box says the total agrees with the records and the ledger. If it is red, do not use the numbers: tell the developer.
- **CSV** and **Excel** download the same table. Text that looks like a formula is made safe.
- Sales count when a parcel is delivered. Refunds count when they are paid.

## 5. Money safety
- **Ledger** shows every posting; debits always equal credits.
- **Finance Dashboard**, **Run reconciliation** checks the ledger against payments, refunds, top-ups and wallets. Run it every day. A difference needs attention the same day.
- A manual correction (Super or Finance with the manage right, through the API) needs a written reason and is listed in **Audit Logs**.
- Settings that change money (commission, fees, minimum payout, wallet top-ups) are under **Commercial Settings** and **Commission Rules**. Every change is in the Audit Logs.

## 6. Data retention and privacy
**Data Retention** shows the rules: order and financial records are kept 5 years and the database refuses to delete them earlier; accounts opened but never used are removed after 6 months.
- The nightly clean-up starts in **test mode**: it only writes down what it would remove. Press **Preview what would be removed** and read the list.
- When the list is right, switch it live: **Commercial Settings**, group retention, turn off "Never-used accounts: only list them, do not delete".
- Customer requests to delete an account appear under **Customers** and are carried out after 7 days. Order and payment records stay without contact details.

## 7. API integrations
**API Integrations** has three tabs.
- *Connections*: PayFast, Shipday, email, SMS, file storage. It shows the mode (test, sandbox, live), last event, the address to give to PayFast or Shipday, and masked keys. Secrets are never shown in full.
- *Webhook events and logs*: everything PayFast and Shipday sent. Filter by service, result and dates. **Try again** exists only for a failed Shipday event. A failed PayFast notification is sent again by PayFast itself.
- *API keys* (Super): **Generate API key**, copy it at once (it is shown only once), **Revoke** when it is no longer needed.

## 8. When something looks wrong
- Page says "Something went wrong on our side" with a reference: send the reference to the developer.
- "Too many attempts": wait the time shown. Limits protect sign-in, codes, password reset, collection codes, top-ups and checkout.
- Reconciliation differences, a report with a red box, or a failed webhook that fails again: stop and contact the developer.
