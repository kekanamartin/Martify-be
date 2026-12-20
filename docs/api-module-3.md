# Martify API, Module 3: warehouses, delivery network and Retail Points

Base URL: `/api/v1`. Everything on this page is new in Module 3. Module 1 and 2 endpoints are in `api-module-2.md`.
Sign in as before (`POST /auth/login`, staff also `POST /auth/login/2fa`) and send `Authorization: Bearer <token>`.

Errors always look like `{ "error": { "code", "message", "details": { "fields": {} } } }`. Codes used by Module 3 besides the usual ones:
`unexpected_parcel` (409, a parcel scanned at the wrong place; it is logged as an extra), `locked` (429, too many wrong collection codes), `code_expired` (410), `not_configured` (503, webhook secret missing), `rate_limited` (429).

## 1. Who can do what

| Role | Permissions added in Module 3 | Sees |
|---|---|---|
| Warehouse manager | `warehouse.portal`, `warehouse.inbound`, `warehouse.fulfil`, `warehouse.manage`, `reports.inventory` | only their own warehouse |
| Warehouse picker (`WAREHOUSE_PICKER`) | `warehouse.portal`, `warehouse.fulfil` | own warehouse; can pick and pack, cannot adjust stock or receive |
| Warehouse receiver (`WAREHOUSE_RECEIVER`) | `warehouse.portal`, `warehouse.inbound` | own warehouse; can receive and dispatch transfers, cannot pick |
| DC manager | `dc.portal`, `reports.inventory` | only their distribution centre |
| Retail Point operator | `retailpoint.portal`, `reports.inventory` | only their Retail Point(s) |
| Delivery partner | `delivery.portal` | only tasks assigned to them |
| Marketplace admin | `logistics.manage`, `returns.manage`, `reports.inventory` | everything |
| Finance admin | `reports.inventory` | all reports |
| Super admin | all | everything |

Staff are tied to a location through the people screens (`/admin/staff`): warehouse roles need a warehouse, DC roles a distribution centre, Retail Point roles a Retail Point. A record that belongs to another location answers **404**, not 403, so its existence is not revealed. A signed-in user without the permission gets **403**, a missing token **401**.

## 2. How an order moves

1. **Checkout** picks one warehouse per warehouse-fulfilled parcel: the customer's own province first, then the nearest province with every item (setting `warehouse.choice_mode`, `warehouse.province_proximity`). The choice and the reason are saved as a `WAREHOUSE_ASSIGNED` event on the parcel, and the stock is reserved in that warehouse only. If no warehouse has everything the customer gets a clear 409.
2. After payment the parcel is `PAYMENT_CONFIRMED` (the pick queue) → `PICKING` → `PACKED`.
3. **Home delivery:** dispatch creates a `HOME_DELIVERY` task with the courier and moves the parcel from `PACKED` to `READY_FOR_COURIER_COLLECTION` (staff see "Waiting for courier", the customer sees "Ready for the courier"). When the courier reports picked up, the parcel becomes `COLLECTED_FROM_VENDOR` (shown as "Picked up by courier" for warehouse parcels). The courier (Shipday or the mock) then reports on the way, completed, or failed. Completed → `DELIVERED`. Failed → a new attempt while `delivery.max_attempts` allows, then `RETURNED_TO_SENDER` and a return record.
4. **Retail Point:** dispatch puts the parcel on a manifest `WAREHOUSE_TO_DC` (`DISPATCHED_TO_DC`) → distribution centre scan-in (`RECEIVED_AT_DC`) → allocation to the Retail Point manifest → manifest dispatch (`DISPATCHED_TO_RETAIL_POINT`) → Retail Point receive (`RECEIVED_AT_RETAIL_POINT`) → ready (`READY_FOR_COLLECTION`, code sent) → collect with the code (`COLLECTED_BY_CUSTOMER`).
5. **Not collected:** after `retail_point.hold_days` the operator returns the parcel (`RETURNED_TO_SENDER`), a return fee is recorded and an `UNCOLLECTED` return opens.
6. **Vendor-fulfilled parcels:** when the vendor sets the parcel to `READY_FOR_COURIER_COLLECTION` a `VENDOR_PICKUP` task is created; the courier's pickup moves it to `COLLECTED_FROM_VENDOR`.

Every scan or provider event writes a `ShipmentEvent` (who, what, where, when). Events marked `visible` appear on the public Track Order page (`POST /track`, field `parcels[].events[]` with `type`, `message`, `location`, `at`). Staff-only lines (for example the warehouse-choice reason, weight refusals, driver notes) stay hidden. The customer gets an in-app, email and SMS update for the main steps. SMS and email go to the development outbox (`GET /dev/outbox`) until real providers are set up.

## 3. Collection code

Six digits (`retail_point.otp_digits`), stored only as an HMAC hash, valid until the holding time ends. After `retail_point.otp_max_attempts` (5) wrong codes the parcel is locked for `retail_point.otp_lock_minutes` (30); during the lock even the right code is refused (429). The customer can ask for a new code (old one stops working) from their account, at most once every 5 minutes. The QR text is `martify:collect:<trackingNumber>:<code>` and can be sent to `POST /retailpoint/collect` as `code`.

## 4. Settings used (all editable in Admin → Settings)

`warehouse.choice_mode`, `warehouse.province_proximity`, `warehouse.adjustment_reasons`, `retail_point.max_parcel_kg` (20), `retail_point.hold_days` (7), `retail_point.reminder_days` (1, 4, 6), `retail_point.otp_digits` (6), `retail_point.otp_max_attempts` (5), `retail_point.otp_lock_minutes` (30), `retail_point.collection_fee` (R10.00), `retail_point.return_fee` (R10.00), `returns.change_of_mind_days` (7), `returns.faulty_months` (6), `delivery.max_attempts` (2).

## 5. Shipday

`SHIPDAY_MODE=mock` (default) keeps everything inside Martify: tasks get ids like `MOCK-ab12cd34` and the administrator moves them with the simulator endpoints. `SHIPDAY_MODE=live` sends tasks to Shipday (`POST {SHIPDAY_API_URL}/orders`, `Authorization: Basic <SHIPDAY_API_KEY>`) and needs `SHIPDAY_API_KEY` and `SHIPDAY_WEBHOOK_SECRET`; mock mode is refused in production. In Shipday set the webhook URL to `https://<api>/api/v1/webhooks/shipday` with the header `token: <SHIPDAY_WEBHOOK_SECRET>`. Events are mapped as: `ORDER_ASSIGNED`, `ORDER_PIKEDUP`, `ORDER_ONTHEWAY`, `ORDER_COMPLETED`, `ORDER_FAILED`. `ORDER_INSERTED`, `ORDER_UNASSIGNED`, `ORDER_DELETE` and `ORDER_INCOMPLETE` are logged and need no change. Each event has a key (order id, event, time) saved with the changes, so Shipday retries are harmless. An event that does not fit the parcel's status is logged as `ignored` and changes nothing. `docs/shipday-api-check.md` lists what must still be confirmed on Martin's real account.

## 6. Pagination

List endpoints with paging take `page` (1) and `pageSize` and answer `{ items, total, page, pageSize }`. Lists without paging answer `{ items }`.

# Endpoints

Rows show the permission needed (any one of the listed ones).

## Warehouse (stock, receiving, transfers, picking)

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /warehouse/me` | `warehouse.portal` or `logistics.manage` | – | `roles`, `can` (inbound, fulfil, manage, approveTransfers), `warehouses[]`, `queues` (toPick, picking, packed, inboundOpen, transfersOpen, returnsExpected), `settings` (`adjustmentReasons`, `retailPointMaxKg`) and `allWarehouses[]` (id, code, name; only for people who may request transfers, empty for pickers and receivers). |
| `GET /warehouse/locations` | `warehouse.portal` or `logistics.manage` | query `warehouseId?` | `items[]` bins: id, code, description, active, warehouse. |
| `POST /warehouse/locations` | `warehouse.manage` or `logistics.manage` | `warehouseId`, `code` (letters, numbers, -), `description?` | 201 bin. 409 if the code exists. |
| `PATCH /warehouse/locations/:id` | `warehouse.manage` or `logistics.manage` | `description?`, `active?` | The bin. |
| `GET /warehouse/stock` | `warehouse.portal` or `logistics.manage` | query `warehouseId?`, `q?`, `page`, `pageSize` | Page of stock rows: product, option, bin, onHand, reserved, available, damaged, `inTransit` (units on the way to this warehouse). |
| `GET /warehouse/movements` | `warehouse.portal` or `logistics.manage` | query `warehouseId?`, `productId?`, `type?`, `from?`, `to?` (YYYY-MM-DD), `page`, `pageSize` | Page of ledger lines: who, role, when, type, bucket, quantity, before, after, reference, reason, note. |
| `POST /warehouse/stock/adjust` | `warehouse.manage` or `logistics.manage` | `warehouseId`, `productId`, `variantId?`, `locationCode?`, `delta` (not 0), `bucket` ON_HAND or DAMAGED, `reason` (from setting `warehouse.adjustment_reasons`), `note?` (needed for "Other") | 201 `{before, after, movementId}`. 422 bad reason, 422 when it would go below zero or below the reserved quantity. |
| `GET /warehouse/labels.pdf` | `warehouse.manage` or `warehouse.inbound` or `logistics.manage` | query `productId`, `variantId?`, `copies` (1 to 240, default 24) | PDF, 24 Code 128 labels per A4 page with the Martify code (MPR + 8 digits), name, SKU and option. |
| `GET /warehouse/inbound` | `warehouse.portal` or `logistics.manage` | query `status?`, `warehouseId?`, paging | Page of inbound shipments for the warehouse. |
| `GET /warehouse/inbound/:id` | `warehouse.portal` or `logistics.manage` | – | Shipment with lines: expected, received good, received damaged. |
| `POST /warehouse/inbound/:id/start` | `warehouse.inbound` or `logistics.manage` | – | Status RECEIVING. |
| `POST /warehouse/inbound/:id/scan` | `warehouse.inbound` or `logistics.manage` | `code` (Martify code, barcode or SKU), `quantity` (default 1), `condition` GOOD or DAMAGED, `locationCode?` | The shipment. Good units go on hand, damaged units into the damaged bucket; every scan writes a ledger line. 422 for a code that is not on this shipment. |
| `POST /warehouse/inbound/:id/complete` | `warehouse.inbound` or `logistics.manage` | `note?` | Status RECEIVED or RECEIVED_WITH_DIFFERENCES (short, over or damaged). The vendor is notified. |
| `POST /warehouse/transfers` | `warehouse.manage` or `logistics.manage` | `fromWarehouseId`, `toWarehouseId`, `items[]` (`productId`, `variantId?`, `quantity`), `reason?` | 201 transfer, reference TRF-YY-000001, status REQUESTED. |
| `GET /warehouse/transfers` | `warehouse.portal` or `logistics.manage` | query `status?`, paging | Transfers where the warehouse is sender or receiver. |
| `GET /warehouse/transfers/:id` | `warehouse.portal` or `logistics.manage` | – | Transfer with lines. |
| `POST /warehouse/transfers/:id/approve` | `logistics.manage` | `note?` | APPROVED. Only an administrator. |
| `POST /warehouse/transfers/:id/reject` | `logistics.manage` | `note?` | REJECTED. |
| `POST /warehouse/transfers/:id/cancel` | `warehouse.manage` or `logistics.manage` | – | CANCELLED (before dispatch). |
| `POST /warehouse/transfers/:id/dispatch` | `warehouse.inbound` or `logistics.manage` | – | IN_TRANSIT. Stock leaves the sender (ledger "transfer_out"). 409 if not approved or if the stock is not free. |
| `POST /warehouse/transfers/:id/scan` | `warehouse.inbound` or `logistics.manage` | `code`, `quantity`, `condition?`, `locationCode?` | Receiving scan at the destination warehouse. |
| `POST /warehouse/transfers/:id/complete` | `warehouse.inbound` or `logistics.manage` | – | RECEIVED or RECEIVED_WITH_DIFFERENCES. Received stock is now available at the destination. |
| `GET /warehouse/parcels` | `warehouse.portal` or `logistics.manage` | query `view` to_pick, picking, packed or dispatched; `warehouseId?`, `q?`, paging | Page of parcels: tracking number, order, destination, units, weight, times. |
| `GET /warehouse/parcels/:id` | `warehouse.portal` or `logistics.manage` | – | Parcel detail. |
| `GET /warehouse/parcels/:id/pick-list` | `warehouse.fulfil` or `logistics.manage` | – | `parcel`, `lines[]` (bin, name, sku, option, quantity, picked, remaining), `complete`. Sorted by bin. |
| `POST /warehouse/parcels/:id/start-pick` | `warehouse.fulfil` or `logistics.manage` | – | Status PICKING; the pick lines are created from the reservations. |
| `POST /warehouse/parcels/:id/pick-scan` | `warehouse.fulfil` or `logistics.manage` | `code`, `quantity` (default 1) | Pick list with the new count. 422 for an item not on the list or too many; 409 when already picked. |
| `POST /warehouse/parcels/:id/pack` | `warehouse.fulfil` or `logistics.manage` | `weightKg`, `packageCount` (default 1) | Status PACKED. Stock leaves the shelf (ledger "pick"). 409 until every line is picked. 422 when the weight is over `retail_point.max_parcel_kg` for a Retail Point parcel (the attempt is logged). |
| `POST /warehouse/parcels/:id/dispatch` | `warehouse.fulfil` or `logistics.manage` | `driverId?` | 201 `{shipmentId, manifest, next, parcel}`. Home delivery: one courier task from the warehouse to the customer. Retail Point: the parcel joins the open manifest to the distribution centre. |
| `GET /warehouse/manifests` | `warehouse.portal` or `logistics.manage` | query `status?` | Manifests leaving the warehouse. |
| `POST /warehouse/manifests/:id/seal` | `warehouse.fulfil` or `logistics.manage` | – | Seals the manifest: status DISPATCHED, no more parcels are added. Returns `{id, reference, status, parcels}`. |
| `GET /warehouse/returns` | `warehouse.portal` or `logistics.manage` | query `status` IN_TRANSIT or RECEIVED | `items[]` returns heading to this warehouse. |
| `POST /warehouse/returns/:id/receive` | `warehouse.inbound` or `logistics.manage` | `items[]` (`itemId`, `receivedQty`, `outcome` RESTOCK or DAMAGED, `note?`) | The return, now RECEIVED. Restocked units go on hand, damaged units to the damaged bucket. `refundStatus` becomes PENDING_MODULE_4; nothing is refunded. |

## Vendor inbound shipments

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /vendor/warehouses` | `vendor.products.write` | – | `items[]` active and inactive warehouses: `id` (the code, for example WH-GP-01), `uuid` (use this in inbound shipments), `code`, `name`, `city`, `province`, `address`, `active`. Defined in the vendor module. |
| `POST /vendor/inbound-shipments` | `vendor.products.write` | `warehouseId`, `items[]` (`productId`, `variantId?`, `quantity`), `carrier?`, `expectedAt?`, `notes?` | 201 shipment IBS-YY-000001, status SUBMITTED. Only the vendor's own products that Martify fulfils (Warehouse fulfilment) are accepted. |
| `GET /vendor/inbound-shipments` | `vendor.products.write` | paging | The vendor's own shipments. |
| `GET /vendor/inbound-shipments/:id` | `vendor.products.write` | – | Shipment with received quantities. 404 for another vendor's. |
| `POST /vendor/inbound-shipments/:id/cancel` | `vendor.products.write` | – | CANCELLED; only while SUBMITTED. |
| `GET /vendor/inbound-shipments/:id/labels.pdf` | `vendor.products.write` | query `copies?` | PDF labels to stick on the boxes. |

## Added for the screens

| Method and path | Who | Notes |
|---|---|---|
| `GET /account/orders/:n` (and admin order detail) | existing | Each parcel now has `deliveredAt`, `events[]` (customer-safe scan events: type, message, location, at) and `collection` (`{status, readyAt, collectBy}` or null). |
| `GET /vendor/products` | vendor | Each product has `variantRows[]` (`id`, `sku`, `options`) so stock can be sent for a single option. |
| `PATCH /admin/logistics/warehouses/:id` | `logistics.manage` | `{active}`. Switching off is refused (409) while the warehouse has parcels, inbound shipments or transfers in progress. |
| `GET /admin/logistics/distribution-centres` | `logistics.manage` | Centres with staff and warehouse. |
| `PATCH /admin/logistics/distribution-centres/:id` | `logistics.manage` | `{active}`; refused while parcels are on the way to it or on its floor. |
| `PUT /admin/settings` | `settings.commercial.write` | New checks: `warehouse.choice_mode` (nearest or most_stock), `retail_point.reminder_days` (whole days 1 to 60), `warehouse.adjustment_reasons` (1 to 20 reasons, must keep "Other"). |

## Distribution centre

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /dc/me` | `dc.portal` or `logistics.manage` | – | `dcs[]` and `queues` (incoming, atDc, openManifests, openDiscrepancies). |
| `GET /dc/parcels` | `dc.portal` or `logistics.manage` | query `view` incoming, at_dc, to_sort, sorted; `dcId?`, paging | Page of parcels. |
| `POST /dc/scan-in` | `dc.portal` or `logistics.manage` | `trackingNumber`, `dcId?`, `damaged?`, `note?` | `{parcel, suggestedAllocation, damaged}`. Parcel becomes RECEIVED_AT_DC. A parcel that is not expected is logged as an EXTRA discrepancy and refused (409); an unknown tracking number is 404. |
| `POST /dc/parcels/:id/allocate` | `dc.portal` or `logistics.manage` | `retailPointId?` (defaults to the order's Retail Point), `routeName?` | 201 `{manifestId, reference, routeName}`. Sorts the parcel onto the open manifest to its Retail Point. |
| `GET /dc/manifests` | `dc.portal` or `logistics.manage` | query `kind?`, `status?` | Manifests in or out of the DC. |
| `GET /dc/manifests/:id` | `dc.portal` or `logistics.manage` | – | Manifest with parcels. |
| `POST /dc/manifests/:id/dispatch` | `dc.portal` or `logistics.manage` | `driverId?` | Outgoing manifest dispatched: each parcel gets a DC to Retail Point task and becomes DISPATCHED_TO_RETAIL_POINT. |
| `POST /dc/manifests/:id/complete` | `dc.portal` or `logistics.manage` | – | Closes an incoming manifest. Every parcel not scanned in becomes a MISSING discrepancy; the answer lists `missing[]`. |
| `GET /dc/discrepancies` | `dc.portal` or `logistics.manage` | query `resolved?` | Missing, extra and damaged parcels. |
| `POST /dc/discrepancies/:id/resolve` | `dc.portal` or `logistics.manage` | `note` | Marks it resolved. |
| `GET /dc/performance` | `dc.portal` or `logistics.manage` | query `from?`, `to?`, `dcId?` | Parcels in/out, average dwell time, discrepancies, on-time share. |

## Retail Point

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /retailpoint/me` | `retailpoint.portal` or `logistics.manage` | – | Assigned Retail Points and queue counts (expected, received, ready, overdue, discrepancies, returnsExpected). |
| `GET /retailpoint/parcels` | `retailpoint.portal` or `logistics.manage` | query `view` expected, received, ready, overdue, history; `retailPointId?`, `q?`, paging | Page of parcels with customer first name and last initial only. |
| `POST /retailpoint/receive` | `retailpoint.portal` or `logistics.manage` | `trackingNumber`, `retailPointId?`, `markReady?`, `damaged?`, `note?` | Parcel RECEIVED (or READY with `markReady`). A parcel for another Retail Point is logged as EXTRA (409). |
| `POST /retailpoint/parcels/:id/ready` | `retailpoint.portal` or `logistics.manage` | – | Parcel READY: holding time starts (`retail_point.hold_days`) and the customer gets the code by email and SMS. |
| `POST /retailpoint/parcels/:id/resend-code` | `retailpoint.portal` or `logistics.manage` | – | New code to the customer; the old one stops working. |
| `POST /retailpoint/collect` | `retailpoint.portal` or `logistics.manage` | `trackingNumber?`, `code` (6 digits, or the QR text `martify:collect:<tracking>:<code>`) | Parcel COLLECTED_BY_CUSTOMER and a collection fee is recorded. 422 wrong code (counts toward the lock); 429 locked; 410 code expired; 409 already collected or not ready. |
| `POST /retailpoint/parcels/:id/return` | `retailpoint.portal` or `logistics.manage` | – | After the holding time: returns an uncollected parcel to the sender (RETURNED_TO_SENDER), records the return fee and opens a return. |
| `GET /retailpoint/manifests` | `retailpoint.portal` or `logistics.manage` | – | Manifests arriving at the Retail Point. |
| `POST /retailpoint/manifests/:id/complete` | `retailpoint.portal` or `logistics.manage` | – | Closes the manifest; parcels not received become MISSING discrepancies. |
| `GET /retailpoint/discrepancies` | `retailpoint.portal` or `logistics.manage` | – | Open and resolved discrepancies. |
| `POST /retailpoint/discrepancies/:id/resolve` | `retailpoint.portal` or `logistics.manage` | `note` | Resolved. |
| `GET /retailpoint/fees` | `retailpoint.portal` or `logistics.manage` | query `from?`, `to?`, `retailPointId?` | Collection and return fees with totals. |
| `GET /retailpoint/returns` | `retailpoint.portal` or `logistics.manage` | – | Approved customer returns expected to be dropped off here. |
| `POST /retailpoint/returns/dropoff` | `retailpoint.portal` or `logistics.manage` | `reference` | Return becomes IN_TRANSIT to the warehouse and a return fee is recorded. |

## Customer: collection and returns

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /account/returns/eligibility/:subOrderNumber` | `account.self` | – | Delivery date, `changeOfMindUntil`, `faultyUntil`, flags for both windows, returnable items, open return. |
| `POST /account/returns` | `account.self` | `subOrderNumber`, `reason` (CHANGE_OF_MIND, FAULTY, WRONG_ITEM, DAMAGED_ON_ARRIVAL, OTHER), `details?`, `method` (PICKUP or RETAIL_POINT_DROP_OFF), `retailPointId?`, `items[]` (`orderItemId`, `quantity`) | 201 return, reference RET-YY-000001, status REQUESTED. 422 outside the windows (`returns.change_of_mind_days`, `returns.faulty_months`) or too many units; 409 when a return is already open. |
| `GET /account/returns` | `account.self` | paging | The customer's returns. |
| `GET /account/returns/:reference` | `account.self` | – | One return with status history. |
| `POST /account/returns/:reference/cancel` | `account.self` | – | Cancels a return that is still waiting. |
| `GET /account/parcels/:trackingNumber/collection` | `account.self` | – | Retail Point name, address, opening hours, `readyAt`, `collectBy`, `expired`, `locked`, `lockedUntil`. The code itself is never returned. |
| `POST /account/parcels/:trackingNumber/collection-code` | `account.self` | – | Makes a new code (the old one stops working), sends it by email, SMS and in the app, and returns `{sent, code, qrText}` once to the signed-in owner so the app can show the code and its QR. 429 if one was sent in the last 5 minutes. |

## Administrator: returns and logistics

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /admin/returns` | `returns.manage` or `logistics.manage` | query `status?`, `kind?`, paging | All returns (customer, uncollected, failed delivery). |
| `GET /admin/returns/:id` | `returns.manage` or `logistics.manage` | – | One return. |
| `POST /admin/returns/:id/approve` | `returns.manage` | `note?`, `warehouseId?` | APPROVED. A pickup return gets a courier task; a drop-off return waits at the Retail Point. |
| `POST /admin/returns/:id/reject` | `returns.manage` | `note?` | REJECTED; the customer is told. |
| `GET /admin/logistics/overview` | `logistics.manage` | – | `parcels` (toPick, picking, packed, inTransit, atDc, atRetailPoint, deliveryFailed), `shipments` (open, taskNotCreated), `attention` (openDiscrepancies, returnsWaitingForDecision, webhookEventsIgnored7d), `warehouseQueues`, `shipday` (mode, provider, webhookConfigured, simulator). |
| `GET /admin/logistics/shipments` | `logistics.manage` | query `status?`, `kind?`, `q?`, paging | Page of shipments. |
| `GET /admin/logistics/shipments/:id` | `logistics.manage` | – | Shipment with events, provider id and proof of delivery. |
| `GET /admin/logistics/shipments/:id/pod-photo` | `logistics.manage` | – | The proof-of-delivery photo (image). |
| `GET /admin/logistics/drivers` | `logistics.manage` | – | Active drivers. |
| `POST /admin/logistics/shipments/:id/assign` | `logistics.manage` | `driverId` | Assigns a driver. |
| `POST /admin/logistics/shipments/:id/send` | `logistics.manage` | – | Sends (or re-sends) the task to the provider. |
| `POST /admin/logistics/shipments/:id/cancel` | `logistics.manage` | – | Cancels the task. |
| `POST /admin/logistics/parcels/:id/vendor-pickup` | `logistics.manage` | – | Creates the courier task that collects a vendor-fulfilled parcel. |
| `GET /admin/logistics/parcels/:id/events` | `logistics.manage` | – | Every scan event of a parcel, including staff-only lines. |
| `GET /admin/logistics/webhook-events` | `logistics.manage` | query `outcome?`, paging | Log of received provider events and what was done. |
| `GET /admin/logistics/discrepancies` | `logistics.manage` | query `resolved?` | All discrepancies. |
| `GET /admin/logistics/dc-performance` | `logistics.manage` | query `from?`, `to?` | Performance of every distribution centre. |
| `POST /admin/logistics/simulator/shipments/:id/advance` | `logistics.manage` | – | Mock courier only: moves one step (assigned, picked up, on the way, completed). 409 with live Shipday. |
| `POST /admin/logistics/simulator/shipments/:id/fail` | `logistics.manage` | `reason?` | Mock courier only: the delivery fails. |

## Driver

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /driver/tasks` | `delivery.portal` | query `view` active or done, paging | The driver's own tasks only. |
| `GET /driver/tasks/:id` | `delivery.portal` | – | Task detail. The customer name, phone and address appear only on the last leg to the customer. |
| `POST /driver/tasks/:id/accept` | `delivery.portal` | – | Internal note that the driver accepted. |
| `POST /driver/tasks/:id/pickup` | `delivery.portal` | – | Picked up (same code path as a Shipday ORDER_PIKEDUP event). |
| `POST /driver/tasks/:id/start` | `delivery.portal` | – | On the way. |
| `POST /driver/tasks/:id/complete` | `delivery.portal` | `recipientName` (needed for the customer leg), `note?`, `photo?` (PNG or JPEG, base64) | Proof of delivery saved; parcel DELIVERED or ARRIVED. 409 if the task is already closed. |
| `POST /driver/tasks/:id/fail` | `delivery.portal` | `reason` (3+ characters) | Failed delivery: a new attempt is created while attempts are left (`delivery.max_attempts`), otherwise the parcel is returned to the sender. The customer is told. |

## Shipday webhook

| Method and path | Who | Request | Response |
|---|---|---|---|
| `POST /webhooks/shipday` | public (secret token) | Header `token: <SHIPDAY_WEBHOOK_SECRET>`. Body `{event, order:{id|order_number}, time?, carrier?, reason?, podUrls?}` | 200 `{status: applied | ignored | duplicate | unknown_order}`. 401 wrong or missing token; 503 when no secret is configured; 422 unreadable body. The same event twice is applied once. |

## Reports

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /reports/inventory/:report` | `reports.inventory` or `logistics.manage` | `:report` = stock, movements, inbound, transfers, retail-points; query `format` json or csv, `warehouseId?`, `retailPointId?`, `from?`, `to?` | JSON `{title, columns, rows, summary}` or a CSV file (plain numbers). Staff see their own location; admins and finance see all. |

## Status values

Shipment status: `CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `ARRIVED`, `DELIVERED`, `FAILED`, `CANCELLED`. Shipment kind: `VENDOR_PICKUP`, `WAREHOUSE_TO_DC`, `DC_TO_RETAIL_POINT`, `HOME_DELIVERY`, `CUSTOMER_RETURN`, `RETURN_TO_SENDER`.
Inbound: `SUBMITTED`, `RECEIVING`, `RECEIVED`, `RECEIVED_WITH_DIFFERENCES`, `CANCELLED`. Transfer: `REQUESTED`, `APPROVED`, `REJECTED`, `IN_TRANSIT`, `RECEIVED`, `RECEIVED_WITH_DIFFERENCES`, `CANCELLED`.
Retail Point parcel: `EXPECTED`, `RECEIVED`, `READY`, `COLLECTED`, `RETURNED`. Manifest: `OPEN`, `DISPATCHED`, `COMPLETED`, `COMPLETED_WITH_DISCREPANCIES`. Discrepancy kind: `MISSING`, `EXTRA`, `DAMAGED`.
Return: `REQUESTED`, `APPROVED`, `REJECTED`, `IN_TRANSIT`, `RECEIVED`, `CANCELLED`; kind `CUSTOMER`, `UNCOLLECTED`, `FAILED_DELIVERY`; `refundStatus` `NOT_STARTED` or `PENDING_MODULE_4`.
Parcel statuses are the 27 from Module 2 (see `api-module-2.md`).

## Hook for Module 4 (refunds)

When a customer return is received, `logisticsEvents` (`src/modules/logistics/hooks.ts`) emits `return.received` with the return id and the restocked and damaged quantities, and the return gets `refundStatus = PENDING_MODULE_4`. Nothing is refunded in Module 3. When a parcel is delivered or collected it emits `parcel.delivered`.

## Fix round (20 Dec)

- `GET /warehouse/parcels?view=dispatched` now also lists `READY_FOR_COURIER_COLLECTION` and `COLLECTED_FROM_VENDOR` parcels. `statusLabel` is wording for staff ("Waiting for courier", "Picked up by courier"); customers get `labelFor(status, fulfilment)` ("Ready for the courier").
- The last parcel scanned in on a warehouse-to-DC manifest closes it: `COMPLETED`, or `COMPLETED_WITH_DISCREPANCIES` when an unresolved discrepancy exists.
- Inventory reports (`/reports/inventory/*`): dates are written as "20 Dec 2026, 14:05 SAST", movement types and counters in words (also in the CSV). The stock summary has `products` (distinct products) and `stockLines`.
- Wrong collection code message: "4 tries left", "1 try left".
- Every `/api/v1` answer carries `Cache-Control: no-store`. The status history no longer stores the internal reason "Derived from sub-order statuses".
- Seed: the demo orders are placed before they are paid. Running `npm run db:seed` again repairs older demo orders and makes the demo home parcel "Ready for the courier".
