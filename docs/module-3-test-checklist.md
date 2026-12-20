# Module 3 test checklist

Manual tests for warehouses, stock, delivery and Retail Points. The Module 3 screens are not built yet, so run these
against the API (Postman, Insomnia or `curl`) while the API runs locally (`npm run dev`). Endpoints are in `api-module-3.md`.
Mark each line Pass or Fail, with a note for every Fail.

Accounts (all use the password `Martify#Test2026`, staff get an email code: open `http://localhost:4000/api/v1/dev/outbox?to=<email>`):

| Role | Email |
| --- | --- |
| Customer | customer@martify.test |
| Marketplace admin / Finance admin / Super admin | marketplace.admin@martify.test, finance.admin@martify.test, superadmin@martify.test |
| Gauteng warehouse manager / picker / receiver | warehouse.gp@martify.test, picker.gp@martify.test, receiver.gp@martify.test |
| KwaZulu-Natal warehouse picker | picker.kzn@martify.test |
| Other provinces' warehouse managers | warehouse.kzn, warehouse.wc, warehouse.ec, warehouse.fs, warehouse.lp, warehouse.mp, warehouse.nw, warehouse.nc @martify.test |
| Gauteng / KZN distribution centre | dc.gp@martify.test, dc.kzn@martify.test |
| Retail Point operator, Rosebank / Umhlanga | retailpoint.rosebank@martify.test, retailpoint.umhlanga@martify.test |
| Driver | driver@martify.test |
| Vendor (warehouse stock) | vendor.ubuntu@martify.test, vendor.coastal@martify.test |

Demo data after `npm run db:seed`: nine warehouses with bins, nine distribution centres, stock in Gauteng, KwaZulu-Natal,
Western Cape, Eastern Cape and Free State, one submitted and one received-with-differences inbound shipment, a requested
and an in-transit stock transfer, order `MTF-26-DEMO01` waiting at the Rosebank Retail Point (collection code **123456**),
order `MTF-26-DEMO02` packed with a mock courier task. Test products: Studio ANC Headphones (has colour options),
Precision Pour-Over Kettle, A4 paper (12.5 kg a box). Do not add stock to "Clear Packing Tape (6 Rolls)": the overselling tests need it low.

Automated part (must pass first):

- [ ] `npm test` in backend/ passes (164 tests).
- [ ] `node scripts/e2e-smoke.mjs <api url>` prints ALL CHECKS PASSED (start the API with `SHIPDAY_WEBHOOK_SECRET=<x>` and run the script with the same value; restart the API between two runs, the login limiter counts attempts).

## 1. Warehouses, roles and bins

- [ ] `GET /warehouse/me` as the Gauteng manager lists only the Gauteng warehouse; as the marketplace admin it lists nine.
- [ ] The Gauteng manager asking for the KZN warehouse's stock gets 404.
- [ ] A customer, a vendor and a driver get 403 on `/warehouse/stock`; no token gives 401.
- [ ] The picker can read stock but `POST /warehouse/stock/adjust` is 403. The receiver cannot start picking (403).
- [ ] Create bin `Z9-T1` in Gauteng; creating it again is refused (409).

## 2. Stock ledger and adjustments

- [ ] Adjust +3 with reason "Stock count correction": the answer shows before and after, and the movement list shows who, when, why.
- [ ] A reason that is not in Settings (`warehouse.adjustment_reasons`) is refused; "Other" needs a note; 0 is refused.
- [ ] Taking more than is on hand, or more than is free (reserved stock), is refused and nothing changes.
- [ ] A damaged adjustment goes into the damaged bucket and does not change the on-hand count.
- [ ] `GET /warehouse/labels.pdf?productId=...&copies=5` opens a PDF with Code 128 barcodes and the Martify code (MPR…); scan one with a phone scanner.

## 3. Vendor inbound shipments and receiving

- [ ] Vendor Ubuntu creates an inbound shipment for the headphones (with a colour) to Gauteng: reference IBS-26-…, status SUBMITTED.
- [ ] A product that the vendor delivers itself (speaker) is refused. Another vendor cannot open the shipment (404); the KZN manager cannot either.
- [ ] The Gauteng receiver starts it, scans the Martify code (or the printed EAN barcode) 7 times good and once damaged; an unknown code is refused; the picker is refused.
- [ ] Complete: status RECEIVED_WITH_DIFFERENCES, on-hand +7, damaged +1, ledger lines "receipt" and "damage", the vendor gets a message.
- [ ] A vendor can cancel a shipment only while it is SUBMITTED. The label PDF for the shipment opens.

## 4. Stock transfers

- [ ] Gauteng manager requests 4 units of A4 paper to Western Cape: REQUESTED. The manager cannot approve it (403) or dispatch it (409).
- [ ] The marketplace admin approves. Gauteng dispatches: Gauteng stock drops by 4, the Western Cape stock list shows 4 "in transit" but not yet available.
- [ ] Western Cape receives 3 by scan and completes: RECEIVED_WITH_DIFFERENCES, Western Cape on-hand +3.
- [ ] A transfer can be rejected and cancelled; from and to must differ.

## 5. Warehouse choice

- [ ] A customer in Gauteng (Home address) buys paper: the parcel is assigned to the Gauteng warehouse; with the "Parents" address (KwaZulu-Natal) it is KZN.
- [ ] When a province has no stock, the nearest province with every item is used (see `warehouse.province_proximity` in Settings). The reason is on the parcel's admin events (`WAREHOUSE_ASSIGNED`).
- [ ] If no warehouse has the whole parcel, checkout says so clearly and does not oversell.

## 6. Pick, pack and dispatch (Retail Point order)

- [ ] Order a kettle for collection at Rosebank and pay. The parcel is in the Gauteng pick queue and not in the KZN one.
- [ ] Pick list shows bins in order. Packing before picking is refused. Scanning a wrong barcode is refused; scanning the kettle counts it; a second scan is refused.
- [ ] Pack with 25 kg: refused (limit 20 kg). Pack with 1.6 kg: PACKED, stock leaves the shelf, the reservation is closed.
- [ ] Dispatch: a manifest MAN-26-… and a mock courier task (`MOCK-…`) are created.
- [ ] Admin: `POST /admin/logistics/simulator/shipments/<id>/advance` four times: assigned, picked up, on the way, delivered to the DC.

## 7. Distribution centre

- [ ] DC Gauteng scans the tracking number in: RECEIVED_AT_DC. Scanning an unknown number gives 404; a parcel not on a manifest to this DC is logged as an extra.
- [ ] Allocate the parcel to the Retail Point: a manifest to Rosebank. Dispatch it: DISPATCHED_TO_RETAIL_POINT and a new task.
- [ ] With two parcels on one manifest, scan only one in and complete the manifest: the other is listed as missing and appears under discrepancies. Resolve it with a note. The KZN DC cannot see or close this manifest (404).
- [ ] `GET /dc/performance` and `GET /admin/logistics/dc-performance` show counts and times.

## 8. Retail Point

- [ ] Umhlanga's operator scanning the Rosebank parcel gets "not sent to this Retail Point" and an extra is logged. Rosebank receives it and marks it ready.
- [ ] The customer receives an SMS and an email with a 6-digit code (see `/dev/outbox`). The public Track Order page shows the steps and not the code.
- [ ] 4 wrong codes give 422; the 5th locks the parcel for 30 minutes; even the right code now gives 429.
- [ ] After the lock (set `locked_until` in the past in the database, or wait) the right code collects it: COLLECTED_BY_CUSTOMER, a R10.00 collection fee shows in `/retailpoint/fees`. Using the code again is refused.
- [ ] Customer: `GET /account/parcels/<tracking>/collection` shows the Retail Point and "collect by" date; asking for a new code twice within 5 minutes gives 429 the second time.
- [ ] Reminders go out on day 1, 4 and 6 of the holding time, once each. After day 7 the code gives 410 and the operator can return the parcel: RETURNED_TO_SENDER, a R10.00 return fee, an "uncollected" return in `/admin/returns`.
- [ ] Try the demo parcel: collect `MTF-26-DEMO01` with code 123456.

## 9. Home delivery, driver and Shipday

- [ ] Order a kettle with home delivery, pick, pack (any weight), dispatch with the driver's id. The driver sees the task in `/driver/tasks`; another driver or a customer does not (403/404).
- [ ] Driver: pickup, start, complete. Complete without a recipient name is refused; a bad photo is refused; a PNG photo is saved and the admin can open `/admin/logistics/shipments/<id>/pod-photo`. The order shows DELIVERED and the customer gets a message.
- [ ] Driver "fail" with a reason: a second attempt is created. A second failure sends the parcel back (RETURNED_TO_SENDER, return kind FAILED_DELIVERY).
- [ ] Webhook: `POST /webhooks/shipday` with the wrong token gives 401; with the right token the first event is `applied`, the same event again is `duplicate`; an unknown order id gives `unknown_order`. `/admin/logistics/webhook-events` lists them.
- [ ] With `SHIPDAY_MODE=live` and no key or secret the API refuses to start; in production `mock` is refused.

## 10. Customer returns

- [ ] A return before delivery is refused. After delivery, `GET /account/returns/eligibility/<sub order>` shows both windows.
- [ ] 10 days after delivery "change of mind" is refused (7-day window), "faulty" is still allowed (6 months). More units than were delivered are refused. A second open return is refused.
- [ ] Admin approves (a courier pickup is created for "pickup" returns). After the courier collects it the return is IN_TRANSIT. A Retail Point drop-off return becomes IN_TRANSIT when the operator enters its reference (R10.00 return fee).
- [ ] The Gauteng warehouse receives it, restocking or marking damaged: ledger lines are written, the return shows PENDING_MODULE_4 and **nothing is refunded**. Another warehouse cannot receive it (404).
- [ ] A customer can cancel a return that is still waiting.

## 11. Reports

- [ ] `/reports/inventory/stock`, `movements`, `inbound`, `transfers`, `retail-points` open as JSON and with `?format=csv` (plain numbers, opens in Excel).
- [ ] Warehouse staff see only their warehouse, Retail Point staff only their fees; finance and admins see everything; a customer or driver gets 403.
- [ ] `/admin/logistics/overview` shows the queues, open discrepancies and the Shipday mode.

## 12. Messages

- [ ] Admin → Notifications: the new templates (parcel update, ready for collection, reminder, delivery failed, inbound received, return requested/decision/received) have an SMS text; editing one with an unknown `{{placeholder}}` is refused.

## 13. Screens (frontend), manual steps

Start the API and `npm run dev` in frontend/. Staff passwords are `Martify#Test2026`; the 2FA code is at `/api/v1/dev/outbox?to=<email>`. Try each step on a phone-size window too (320 to 430 px wide): no page may scroll sideways, buttons must be large, tables turn into cards.

**Menus and access**
- [ ] `warehouse.gp` sees Dashboard, Picking, Packing, Dispatch, Manifests, Inbound, Stock, Adjustments, Transfers, Returns, Reports. `picker.gp` sees no Adjustments, Inbound, Transfers or Returns; `receiver.gp` sees no Picking. Opening a hidden address shows "You do not have access to this area".
- [ ] `dc.gp` only sees DC menus, `retailpoint.rosebank` only Retail Point menus, `driver` only My Tasks. `finance.admin` sees Inventory Reports but not Logistics or Returns. `marketplace.admin` sees the whole Logistics Network section.

**Vendor** (`vendor.coastal`)
- [ ] Inbound Shipments → New: submitting empty shows errors; choose Gauteng, paper, 25 units → shipment IBS-…. Detail shows expected / received / damaged / short, "Print box labels (PDF)" downloads, "Cancel shipment" works while Submitted. A product set to "vendor" fulfilment is not offered.
- [ ] Martify Warehouses lists the active warehouses.

**Warehouse** (`receiver.gp`, `picker.gp`, `warehouse.gp`)
- [ ] Inbound → Receive → Start receiving → scan the SKU (type + Enter works like a scanner). A code that is not on the shipment shows a red message. "Finish receiving" lists differences; confirm. Labels PDF per line.
- [ ] Stock & Movements: search, bin filter, status tabs, History opens the ledger. Adjustments: reason list comes from settings; "Other" needs a note; going below reserved is refused.
- [ ] Transfers: request (manager), admin approves under Admin → Stock Transfers, sender dispatches, receiver scans and confirms.
- [ ] Picking: Start picking, scan wrong barcode (red), scan the right one, go to Packing. Packing 25 kg for a Retail Point parcel shows the 20 kg warning and the button is disabled. Pack 3.2 kg, Dispatch (label button prints), Manifests → Seal.
- [ ] Returns: open an IN_TRANSIT return, set units and good/damaged, confirm. The text says no refund is paid.
- [ ] Reports: each report tab, date filters, Download CSV.

**DC** (`dc.gp`): scan-in (unknown number is red; damaged switch), Sorting → Allocate (route name optional), Manifests → Leaving → Dispatch, Arriving → Close (missing parcels become differences), Discrepancies → Resolve needs a note, Performance figures.

**Retail Point** (`retailpoint.rosebank`): Receive by scan with "put on the shelf now"; Ready list shows days left and "Send new code"; Collection: scan the label, wrong code (red, tries left), right code `123456` for `MTF-26-DEMO01`; scanning the customer's QR text collects at once; a second scan says already collected. To Return shows parcels past the holding time. Customer Returns: type the RET reference. Fee Records show totals.

**Driver** (`driver`): My Tasks, open a task, picked up → on the way → Delivered needs the name; add a photo (phone camera) → saved. "I could not deliver" needs a reason.

**Customer**: order detail shows the Tracking timeline; a parcel ready at a Retail Point shows name, address, hours, days left and "Show my collection code" (code and QR; asking again within 5 minutes shows the message). Public Track Order shows the timeline only. "Return an item" on a delivered parcel: windows are shown, outside the window the form is blocked with a clear message; refund text says it is processed after we receive and check the item. My Returns list and detail; cancel while Requested. Wallet and Refund History still say Coming later.

**Admin**: Logistics dashboard, Warehouses (detail, bins, staff, switch on/off), Distribution Centres, Retail Points (edit), Transfers (approve/reject), Shipments (assign driver, send, cancel, events, proof photo; test courier buttons only in mock mode), Drivers, Shipday (mode and event log), Returns (approve/reject), Settings (Retail Points, Warehouses, Return windows groups; reminder days and adjustment reasons are editable lists).

## 14. Fix round (20 Dec), manual steps

1. **Home delivery status.** Warehouse, Dispatch, press Dispatch on a home-delivery parcel. It leaves "Ready to dispatch", appears under "Dispatched" with the badge "Waiting for courier", and the dashboard "Packed, to dispatch" goes down by one. The customer's order page says "Ready for the courier". In Admin, Shipments, use "Move one step on" twice: the badge changes to "Picked up by courier" (staff and customer) before "Out for delivery".
2. **Proof of delivery** (driver task and admin shipment): with no receiver name it says "Delivered · date", never "Received by not recorded".
3. **Vendor, New inbound shipment.** Send with empty lines: only "Choose a product" errors. Choose two different products: no "listed twice" message. Choose the same product twice: the message shows, and it disappears when you change one line.
4. **Warehouse, Receive shipment.** Before any scan every line says "Not received yet" (grey). After finishing, a line with nothing received shows "Short" in red.
5. **No 304 errors.** Open the order page twice in a row (and after "Disable cache" is off): no "Request failed (304)".
6. **Wording.** Retail Point, wrong code: "4 tries left" ... "1 try left". Order status history shows Warehouse, Distribution centre, Retail Point and Courier, and no "Derived from sub-order statuses".
7. **Reports.** Warehouse, Reports, Stock movements: times like "20 Dec 2026, 14:05 SAST"; "Picked for an order", "Good stock". Admin, Inventory: "Products" counts products and "Stock lines" counts lines. Download the CSV: same wording.
8. **Scanners.** On Transfers (receive), Incoming parcels (DC and Retail Point), Receiving and Picking: scan 5 codes fast with Enter between them. Every code is checked in order and a "n more scans waiting" line shows; errors of earlier scans stay visible (up to 5 lines).
9. **Customer return form.** Units starts at 1 (or the most that can be returned, if less). Set it to 0 to leave an item out.
10. **DC, Incoming parcels.** The placeholder is "MTR…" and the label says the tracking number starts with MTR.
11. **DC manifest.** Scan in the only parcel of an "Arriving" manifest: the manifest becomes Completed by itself. With a parcel still missing it stays open until "Close manifest".
12. **Seed.** After `npm run db:seed`, MTF-26-DEMO01 and 02 show Paid after Placed.

