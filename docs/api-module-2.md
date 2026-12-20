# Martify API: Module 2 (cart, checkout, orders, payments)

This file describes every endpoint added in Module 2. The Module 2 frontend is built from it.
Module 1 endpoints (auth, catalogue, vendor registration, account profile and addresses, admin
vendors, catalogue, people and settings) are unchanged and are not repeated here.

## 1. Conventions

- **Base URL:** `/api/v1` (locally `http://localhost:4000/api/v1`, or `/api/v1` through the Vite proxy).
- **Auth:** `Authorization: Bearer <token>` from `POST /auth/login` (Module 1).
- **Who can call:** each endpoint lists one of:
  - `public`: no sign-in.
  - `signed in`: any signed-in user.
  - `customer`: permission `account.self` (role Customer).
  - `vendor`: permission `vendor.orders` (role Vendor). The vendor's own store is always used; ids of other vendors' records answer 404.
  - a staff permission such as `orders.read`. Default roles:

    | Permission | Super Admin | Marketplace Admin | Finance Admin |
    |---|---|---|---|
    | `orders.read` | yes | yes | yes |
    | `orders.manage` | yes | yes | no |
    | `payments.read` | yes | yes | yes |
    | `payments.refund` | yes | no | yes |
    | `promotions.manage`, `reviews.moderate`, `support.manage`, `notifications.manage`, `retailpoints.manage`, `privacy.manage` | yes | yes | no |
    | `reports.read` | yes | yes | yes |

- **Money:** numbers in rand with two decimals (for example `1149.5`). All totals are calculated on
  the server. Prices include VAT. `vatIncluded` is the VAT inside an amount (only for VAT-registered vendors).
- **Dates:** ISO 8601 strings in UTC. Date filters (`from`, `to`) are `YYYY-MM-DD`.
- **Ids:** products are addressed by slug (`productId`, the same `id` as in Module 1 product cards).
  Orders by `orderNumber` (for example `MTF-26-7KQ2ZD`). Sub-orders, invoices and most other records by UUID.
- **Lists:** paged lists return `{ items, total, page, pageSize, pages }`. Short lists return `{ items }`.
- **Errors:** always `{ "error": { "code", "message", "details"? } }`. `message` can be shown to the user.

  | Status | `code` | When |
  |---|---|---|
  | 401 | `unauthorized` | not signed in, or the session ended |
  | 403 | `forbidden` | signed in but not allowed (also: a vendor moving a parcel to a status it may not set) |
  | 404 | `not_found` | not found, or it belongs to someone else |
  | 409 | `conflict` | the action does not fit the current state (stock sold out, coupon used up, invalid status move, ticket closed) |
  | 422 | `validation_error` | invalid input; `details.fields` maps field names to messages, for example `{ "fields": { "addressId": "Choose a delivery address." } }` |
  | 429 | `rate_limited` | too many requests (checkout, coupon and tracking endpoints have their own limits) |

- **Rate limits** (per IP): checkout and pay-again 20 per 10 minutes; coupon validation and checkout quote 30 per 10 minutes; public tracking 20 per 15 minutes.

### Statuses

Order statuses (`status` on sub-orders; the master order status is derived from its sub-orders):

`PENDING_PAYMENT`, `PAYMENT_FAILED`, `PAYMENT_CONFIRMED`, `AWAITING_VENDOR_PROCESSING`, `PROCESSING`,
`READY_FOR_COURIER_COLLECTION`, `COLLECTED_FROM_VENDOR`, `RECEIVED_AT_WAREHOUSE`, `PICKING`, `PACKED`,
`DISPATCHED_TO_DC`, `RECEIVED_AT_DC`, `DISPATCHED_TO_RETAIL_POINT`, `RECEIVED_AT_RETAIL_POINT`,
`READY_FOR_COLLECTION`, `COLLECTED_BY_CUSTOMER`, `OUT_FOR_DELIVERY`, `DELIVERED`, `DELIVERY_FAILED`,
`RETURNED_TO_SENDER`, `RETURN_REQUESTED`, `RETURN_IN_TRANSIT`, `RETURNED`, `PARTIALLY_RETURNED`,
`PARTIALLY_REFUNDED`, `REFUNDED`, `CANCELLED`.

Every response that has a `status` also has `statusLabel` (for example "Awaiting vendor processing").
Only moves allowed by the status engine are accepted; every move is saved with time, actor role, actor and reason.

- Customer may cancel while a parcel is `PENDING_PAYMENT`, `PAYMENT_FAILED`, `PAYMENT_CONFIRMED` or `AWAITING_VENDOR_PROCESSING` (until packing starts).
- Vendor (vendor-fulfilled parcels only): `AWAITING_VENDOR_PROCESSING → PROCESSING`, `PROCESSING → READY_FOR_COURIER_COLLECTION`, `READY_FOR_COURIER_COLLECTION → PROCESSING`.
- Warehouse, DC, Retail Point and courier moves arrive in Module 3; admins can make any valid move now.

Master status rules: all parcels cancelled gives `CANCELLED`; cancelled parcels are otherwise ignored;
all the same gives that status; any unpaid gives `PENDING_PAYMENT`; any refund gives `PARTIALLY_REFUNDED`;
returns give `RETURN_REQUESTED` or `PARTIALLY_RETURNED`; all delivered or collected gives `DELIVERED`;
otherwise the least advanced parcel's status.

`paymentState` on an order: `UNPAID`, `PAID`, `FAILED`, `PARTIALLY_REFUNDED`, `REFUNDED`.
Payment `status`: `PENDING`, `COMPLETE`, `FAILED`, `CANCELLED`, `PARTIALLY_REFUNDED`, `REFUNDED`.

### Money rules (all from Settings, editable in the admin dashboard)

| Setting key | Used for |
|---|---|
| `tax.vat_rate` | VAT rate (15). VAT applies only to products of VAT-registered vendors. |
| `tax.martify_vat_registered` | If true, VAT is also shown inside the delivery fee. |
| `tax.invoice_seller_note` | Agent wording printed on invoices. |
| `delivery.weight_bands` | `[{ maxKg, home, retailPoint }]`, placeholder bands; last band may have `maxKg: null`; `retailPoint: null` = not offered at that weight. |
| `delivery.fee_mode` | `per_order` (one fee on the total weight, shared between parcels by weight) or `per_vendor` (a fee per parcel). |
| `delivery.free_threshold` | Free delivery when goods after discounts reach this amount (0 = never free). |
| `retail_point.max_parcel_kg` | Heaviest parcel a Retail Point accepts (20). |
| `commission.category_rates`, `commission.default_rate` | Commission per top-level category. |
| `checkout.reservation_minutes` | How long stock is held for an unpaid order (30). |
| `checkout.max_quantity_per_line` | Most units of one product per order (20). |
| `checkout.cooling_off_days` | Shown at checkout (7). |
| `promotions.coupon_max_percent`, `promotions.coupon_max_fixed`, `promotions.coupon_max_per_customer`, `promotions.max_promo_discount_percent` | Limits for coupons and promotions. |
| `support.ticket_categories` | Topics a customer can choose for a ticket. |
| `retention.deletion_grace_days`, `retention.financial_records_years` | Delete-my-account timing and what is kept. |

Public settings (for the storefront to show thresholds and fees) come from Module 1's `GET /settings/public`.

### The totals object (`Totals`)

Returned by the cart, guest cart, quote and coupon endpoints.

```json
{
  "deliveryMethod": "HOME_DELIVERY",
  "items": [{
    "key": "fluted-stoneware-vase",            // slug, or "slug:variantUuid"
    "id": "6b1e…",                              // cart line id (signed-in cart only; null in quotes)
    "productId": "fluted-stoneware-vase", "productUuid": "…", "variantId": null, "variantOptions": null,
    "name": "Fluted Stoneware Vase", "sku": "UHT-VAS-FLT", "image": "/images/prod_vase.jpg",
    "vendorId": "ubuntu-home-and-tech", "vendorName": "Ubuntu Home & Tech", "fulfilment": "vendor",   // or "warehouse"
    "quantity": 2, "available": 22,
    "listUnitPrice": 749, "unitPrice": 749,
    "promotion": null,                          // or { "type": "TODAYS_DEAL", "title": "…", "endsAt": "…" }
    "lineSubtotal": 1498, "couponDiscount": 0, "lineTotal": 1498, "vatIncluded": 195.39, "weightKg": 3.2,
    "problem": null                             // e.g. "Only 3 left.", "Sold out.", "Choose an option for this product."
  }],
  "parcels": [{ "vendorId": "ubuntu-home-and-tech", "vendorName": "Ubuntu Home & Tech", "fulfilment": "vendor",
                "vatRegistered": true, "subtotal": 1498, "discount": 0, "deliveryFee": 99, "vatIncluded": 195.39, "total": 1597, "weightKg": 3.2 }],
  "subtotal": 1498, "promoSavings": 0, "discount": 0, "deliveryFee": 99, "vatIncluded": 195.39, "total": 1597,
  "totalWeightKg": 3.2, "freeDelivery": false, "freeDeliveryThreshold": 1000, "amountToFreeDelivery": 0,
  "deliveryOptions": {
    "homeDelivery": { "available": true, "fee": 129 },
    "retailPoint": { "available": true, "fee": 79, "maxParcelKg": 20 }
  },
  "coupon": null,       // or { "code": "WELCOME10", "valid": true, "message": null, "discount": 74.9, "fundedBy": "MARTIFY" }
  "holdMinutes": 30, "coolingOffDays": 7,
  "problems": [{ "productId": "hardwood-garden-trowel", "message": "Only 3 left." }],   // productId null for delivery problems
  "canCheckout": true
}
```

- One parcel (sub-order) is made per vendor and fulfilment method (`vendor` = the vendor ships,
  `warehouse` = Martify warehouse stock), so one vendor can have two parcels in rare cases.
- `unitPrice` is the promotion price when a live promotion applies (and its stock limit allows), else the normal price
  (variant price when the variant has one). `listUnitPrice` is the normal price. `promoSavings` = sum of the differences.
- `canCheckout` is false when the cart is empty, any line has a `problem`, the delivery method cannot be used
  (for example a parcel over 20 kg with Retail Point), or the coupon is not valid.

### Order objects

`OrderSummary` (lists):

```json
{ "id": "…", "orderNumber": "MTF-26-7KQ2ZD", "status": "PROCESSING", "statusLabel": "Processing", "paymentState": "PAID",
  "placedAt": "…", "deliveryMethod": "HOME_DELIVERY", "total": 1902.5, "itemCount": 4, "parcelCount": 3,
  "vendors": ["Ubuntu Home & Tech", "Karoo Craft Co."], "images": ["/images/prod_vase.jpg"] }
```

`OrderDetail` (customer and staff):

```json
{
  "id": "…", "orderNumber": "…", "status": "…", "statusLabel": "…", "paymentState": "PAID",
  "placedAt": "…", "paidAt": "…", "cancelledAt": null, "payBy": null,     // payBy: stock hold end while unpaid
  "email": "customer@martify.test", "deliveryMethod": "HOME_DELIVERY",
  "shippingAddress": { "label": "Home", "recipient": "…", "phone": "…", "line1": "…", "line2": null, "suburb": "…", "city": "…", "province": "…", "postalCode": "…" },
  "retailPoint": null,     // or { id, code, name, address, suburb, city, openingHours, phone }
  "subtotal": 0, "discount": 0, "couponCode": null, "deliveryFee": 0, "vatIncluded": 0, "total": 0, "totalWeightKg": 0,
  "canPay": false,         // true while unpaid and payable again
  "canCancel": true,       // at least one parcel can still be cancelled by the customer
  "parcels": [{
    "id": "…", "subOrderNumber": "MTF-26-7KQ2ZD-1", "vendor": { "id": "slug", "name": "…" }, "fulfilment": "vendor",
    "trackingNumber": "MTR4H7K2Q9XWZ", "courierReference": null, "status": "…", "statusLabel": "…",
    "subtotal": 0, "discount": 0, "deliveryFee": 0, "vatIncluded": 0, "total": 0, "weightKg": 0, "cancelReason": null,
    "canCancel": true, "invoice": { "id": "…", "invoiceNumber": "INV-000012" },    // null until paid
    "items": [{ "id": "…", "productId": "slug", "productUuid": "…", "name": "…", "sku": "…", "image": "…", "variantOptions": null,
                "quantity": 2, "cancelledQuantity": 0, "listUnitPrice": 0, "unitPrice": 0, "promoDiscount": 0, "couponDiscount": 0,
                "lineTotal": 0, "vatIncluded": 0, "weightKg": 0, "review": null, "canReview": false }],
    "history": [{ "status": "PAYMENT_CONFIRMED", "label": "Payment confirmed", "from": "PENDING_PAYMENT", "at": "…", "reason": null, "by": "PAYFAST" }]
  }],
  "history": [ /* master order history, same shape */ ],
  "payments": [{ "reference": "PAY-…", "status": "COMPLETE", "amount": 0, "refunded": 0, "mode": "mock", "createdAt": "…", "verifiedAt": "…" }],
  "refunds": [{ "reference": "RFD-…", "amount": 0, "status": "COMPLETED", "reason": "…", "createdAt": "…", "completedAt": "…" }]
}
```

`by` is the actor role: `CUSTOMER`, `VENDOR`, `ADMIN`, `PAYFAST` or `SYSTEM`.

`VendorOrder` (vendor views; also inside the admin order detail):

```json
{
  "id": "…", "subOrderNumber": "…", "orderNumber": "…", "placedAt": "…", "paidAt": "…",
  "status": "…", "statusLabel": "…", "fulfilment": "vendor", "warehouse": null,     // or { code, name }
  "trackingNumber": "…", "courierReference": null, "deliveryMethod": "HOME_DELIVERY",
  "destination": { "type": "home", "recipient": "Claire Bennett", "suburb": "Rosebank", "city": "Johannesburg", "province": "Gauteng" },
  //   or { "type": "retail_point", "retailPoint": { "code", "name", "city" } }   (no phone, email or street address)
  "weightKg": 0,
  "money": { "subtotal": 0, "discount": 0, "discountFundedByVendor": 0, "discountFundedByMartify": 0, "vatIncluded": 0,
             "commission": 0, "vendorAmount": 0, "deliveryFee": 0, "customerPaid": 0 },
  "cancelReason": null, "invoice": null,
  "items": [ /* item shape above, plus "commissionRate", "commission", "vendorAmount" */ ],
  "history": [ /* history shape */ ]
}
```

Money split: `commission` = commission rate × (what the customer paid for the goods + discounts funded by Martify);
`vendorAmount` = that sales value − commission. Vendor-funded discounts reduce the vendor amount.

---

## 2. Storefront (public)

### GET /promotions
`public`. Live promotions with their products.

Query: `type` optional, one of `todays-deals`, `one-day-only`, `special-offers`.

200:
```json
{ "items": [{ "id": "…", "type": "TODAYS_DEAL", "slug": "todays-deals", "typeLabel": "Today's Deals", "title": "…", "description": null,
  "startsAt": "…", "endsAt": "…",
  "products": [ /* Module 1 product card */ + { "promoPrice": 749, "stockLimit": null, "sold": 0, "remaining": null } ] }] }
```

Product cards from Module 1 (`GET /products`, `GET /products/:slug`, related products, wishlist) now also have
`promotion: null | { type, slug, title, price, endsAt, remaining }`. When a promotion is live, the card `price` is the
promotion price, `compareAt` the normal price, and the promotion slug is added to `collections`.
Sorting by price uses the normal price across pages and the shown price within a page.

### GET /retail-points
`public`. Active Retail Points for the locator and checkout.
Query: `province` (name or code, optional), `q` (name, city, suburb or postal code, optional).

200: `{ "items": [RetailPoint] }` where
```json
{ "id": "…", "code": "RP-GP-0001", "name": "…", "address": "…", "suburb": "Rosebank", "city": "Johannesburg", "postalCode": "2196",
  "province": "Gauteng", "provinceCode": "GP", "phone": "…", "openingHours": "…", "latitude": -26.1457, "longitude": 28.0436, "active": true }
```

### GET /retail-points/:code
`public`. One active Retail Point by code. 404 if unknown or inactive.

### POST /cart/preview
`public`. Prices a guest cart kept in the browser (today's prices, promotions, stock). Nothing is saved.

Body: `{ "items": [{ "productId": "slug", "variantId": "uuid|null", "quantity": 1 }], "deliveryMethod": "HOME_DELIVERY" }` (max 100 items; `deliveryMethod` optional).

200: `Totals` (items have `id: null`; coupons are not applied for guests).

### GET /products/:id/reviews
`public`. Published reviews of a product (`:id` = slug or UUID). Query: `page`, `pageSize` (max 50).

200:
```json
{ "items": [{ "id": "…", "rating": 5, "title": "…", "body": "…", "author": "Claire B.", "verifiedBuyer": true, "createdAt": "…" }],
  "total": 1, "page": 1, "pageSize": 10, "pages": 1,
  "summary": { "rating": 4.9, "reviewCount": 218, "distribution": { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } } }
```

### POST /track
`public`, rate limited. Order tracking without sign-in.

Body: `{ "orderNumber": "MTF-26-… or MTR… tracking number or sub-order number", "email": "email used for the order" }`.

200:
```json
{ "orderNumber": "…", "status": "…", "statusLabel": "…", "placedAt": "…", "deliveryMethod": "HOME_DELIVERY",
  "destination": { "city": "Johannesburg", "province": "Gauteng" },        // or { "retailPoint": { name, city, address, openingHours } }
  "parcels": [{ "subOrderNumber": "…", "vendorName": "…", "trackingNumber": "…", "status": "…", "statusLabel": "…",
                "items": [{ "name": "…", "quantity": 1, "image": "…" }],
                "timeline": [{ "status": "…", "label": "…", "at": "…" }] }] }
```
Errors: 404 (same answer when the number or the email is wrong), 422, 429. No street address, phone or payment data is returned.

### POST /payments/payfast/itn
`public` (PayFast only). PayFast's server-to-server notification, `application/x-www-form-urlencoded`.
The frontend never calls this. Checks, in order: signature (with passphrase), merchant id, source address
(sandbox/live: must resolve from PayFast's hosts), payment reference, amount (within 1 cent), PayFast id
consistency, and PayFast's own confirmation (`/eng/query/validate`, sandbox/live). Then `COMPLETE` marks the
order paid; `FAILED`/`CANCELLED` mark it failed and release stock. Repeats change nothing.
Every call is logged (admin Payments page). Answers `200 OK` (processed, duplicate, ignored) or `400 REJECTED`.

---

## 3. Cart and wishlist (customer)

The signed-in cart lives on the server. Guests keep `{ productId, variantId, quantity }[]` in the browser
and call `POST /cart/merge` right after sign-in (then clear the browser copy).

### GET /cart
`customer`. Query: `deliveryMethod` (`HOME_DELIVERY` default, or `RETAIL_POINT`), `coupon` (optional code to preview).
200: `Totals` (each item has its cart line `id`).

### POST /cart/items
`customer`. Adds to the cart (quantity is added to an existing line, capped at `checkout.max_quantity_per_line`).
Body: `{ "productId": "slug", "variantId": "uuid|null", "quantity": 1 }`.
201: `Totals`. Errors: 404 product not for sale; 422 `variantId` missing (product has options) or not an option of the product.

### PATCH /cart/items/:id
`customer`. Body: `{ "quantity": 0-999 }` (0 removes the line). 200: `Totals`. 404 unknown line.

### DELETE /cart/items/:id
`customer`. 200: `Totals`. 404 unknown line.

### DELETE /cart
`customer`. Empties the cart. 200: `Totals`.

### POST /cart/merge
`customer`. Body: `{ "items": [{ "productId", "variantId", "quantity" }] }` (max 100). For a product in both carts
the larger quantity is kept, so merging twice never doubles quantities.
200: `Totals` + `"skipped": [{ "productId": "…", "message": "Product not found." }]`.

### GET /wishlist
`customer`. 200:
```json
{ "count": 2, "ids": ["slug-a", "slug-b"],
  "items": [{ "productId": "slug-a", "addedAt": "…", "available": true, "product": { /* product card or null */ } }] }
```
Products that are no longer for sale stay in the list with `available: false` and `product: null`.

### PUT /wishlist/:productId
`customer`. Saves a product (slug or UUID). 200: wishlist. 404 unknown product.

### DELETE /wishlist/:productId
`customer`. 200: wishlist.

### POST /wishlist/merge
`customer`. Body: `{ "productIds": ["slug", …] }` (max 200; unknown ids ignored). 200: wishlist.

The header wishlist badge uses `count` (hidden at 0). Guests keep saved ids in the browser (`mf.saved`) and merge at sign-in.

---

## 4. Coupons and checkout (customer)

### POST /coupons/validate
`customer`, rate limited. Checks a code against the current cart.
Body: `{ "code": "welcome10", "deliveryMethod": "HOME_DELIVERY" }` (code is case-insensitive).
200: `{ "valid": true, "message": null, "code": "WELCOME10", "discount": 74.9, "totals": Totals }`.
When not valid, `valid: false` and `message` says why: unknown or inactive, not started, expired, fully used,
already used the most times allowed for this customer, minimum spend not reached, or (vendor coupon) no items from that vendor.

Coupon rules: percentage (optional maximum discount) or fixed amount; minimum spend; start and end date;
total use limit; per-customer limit; `fundedBy` `MARTIFY`, `VENDOR` or `SHARED` (with the vendor's share), recorded on
each order line for settlement in Module 4. A vendor's coupon only discounts that vendor's items. Uses count from
checkout and are given back if the order is not paid (failed, expired or cancelled).

### POST /checkout/quote
`customer`, rate limited. Final totals for the checkout page.
Body: `{ "deliveryMethod": "HOME_DELIVERY" | "RETAIL_POINT", "addressId": "uuid?", "retailPointId": "uuid or code?", "couponCode": "?" }`.
The address is used to prefer the warehouse in the customer's province. 200: `Totals`.

### POST /checkout
`customer`, rate limited. Places the order from the server cart and returns the PayFast form.

Body:
```json
{ "deliveryMethod": "HOME_DELIVERY", "addressId": "uuid (home delivery)", "retailPointId": "uuid or code (Retail Point)",
  "couponCode": "WELCOME10", "acceptTerms": true }
```
Any totals sent by the browser are ignored.

What happens (one database transaction): re-price the cart, take a coupon use, create one master order and one
sub-order per vendor parcel with its own tracking number, save every line's money split, reserve stock
(atomic, never oversold; warehouse stock prefers the customer's province), create a pending PayFast payment.
The cart is emptied only when payment is confirmed.

201:
```json
{ "order": OrderDetail,
  "payment": { "reference": "PAY-8K2…", "amount": 1902.5, "mode": "mock", "payBy": "2026-12-19T11:30:00.000Z" },
  "redirect": { "mode": "mock", "method": "POST", "url": "https://sandbox.payfast.co.za/eng/process",
                "fields": { "merchant_id": "…", "merchant_key": "…", "return_url": "…", "cancel_url": "…", "notify_url": "…",
                            "name_first": "…", "name_last": "…", "email_address": "…", "m_payment_id": "PAY-…", "amount": "1902.50",
                            "item_name": "Martify order MTF-26-…", "custom_str1": "MTF-26-…", "signature": "…" } } }
```
The frontend builds a hidden form with `redirect.fields` and posts it to `redirect.url` (keep the field order).
In mock mode `url` is the local mock payment page (`/api/v1/dev/payfast/pay`).

Errors: 422 missing `acceptTerms`, address or Retail Point, empty cart; 404 address not the customer's, Retail Point unknown or inactive;
409 cart changed (`message` explains: sold out, only N left, coupon no longer valid, Retail Point weight limit).

PayFast returns the browser to `APP_URL/payment/result?order=<orderNumber>&outcome=return|cancelled`.
That page must **not** treat the order as paid: poll `GET /account/orders/:orderNumber/payment-status`
(every 2 to 3 seconds for up to a minute) until `paymentState` is `PAID` or `FAILED`.

### POST /checkout/orders/:orderNumber/pay
`customer`, rate limited. Pay again for an unpaid order (after a failed, cancelled or abandoned payment).
Holds the stock again (409 if it has sold out) and returns the same shape as `POST /checkout` (status 200).
409 if already paid; 404 not the customer's order.

---

## 5. Customer account

### GET /account/orders
`customer`. Query: `status` (optional), `page`, `pageSize` (max 50). 200: paged `OrderSummary`.

### GET /account/orders/:orderNumber
`customer`. 200: `OrderDetail`. 404 if not the customer's.

### GET /account/orders/:orderNumber/payment-status
`customer`. For the payment result page.
200: `{ "orderNumber": "…", "paymentState": "UNPAID", "status": "PENDING_PAYMENT", "payment": { "reference": "…", "status": "PENDING" }, "payBy": "…" }`.

### POST /account/orders/:orderNumber/cancel
`customer`. Body: `{ "reason": "3-300 characters", "parcels": ["sub-order id or number", …] }` (`parcels` optional = everything still cancellable).
Rules: allowed until packing starts. An unpaid order can only be cancelled as a whole (stock and coupon use are released).
Paid parcels are refunded in full to the original payment method (PayFast refund; immediate in mock mode).
200: `{ "cancelled": ["MTF-…-2"], "refunds": 1, "order": OrderDetail }`.
Errors: 409 a parcel is already being packed; 422 nothing left to cancel or a partial cancel of an unpaid order; 404.

### GET /account/invoices
`customer`. 200: `{ "items": [Invoice] }` where
```json
{ "id": "…", "invoiceNumber": "INV-000012", "title": "Tax invoice", "issuedAt": "…", "orderNumber": "…", "subOrderNumber": "…",
  "vendorName": "Ubuntu Home & Tech", "vatRegistered": true, "amount": 1597, "vatTotal": 195.39 }
```
One invoice per paid parcel, issued in the vendor's name with Martify as agent. `title` is "Tax invoice" for
VAT-registered vendors and "Invoice" (no VAT lines) for others. Numbers are sequential and never reused.

### GET /account/invoices/:id/pdf
`customer`. `:id` = invoice UUID or number. 200: `application/pdf` download. 404 if not the customer's.

### GET /account/tickets
`customer`. 200: `{ "items": [Ticket] }`, `Ticket` = `{ id, reference, subject, category, status, orderNumber, createdAt, updatedAt, closedAt }`.
Ticket `status`: `OPEN`, `AWAITING_CUSTOMER`, `CLOSED`.

### POST /account/tickets
`customer`. Body: `{ "subject": "3-140", "category": "one of support.ticket_categories", "orderNumber": "optional, own order", "message": "10-5000" }`.
201: `Ticket`. 422 unknown category or order not on the account.

### GET /account/tickets/:reference
`customer`. 200: `Ticket` + `"messages": [{ "id", "from": "customer|staff", "author": "Martify Support|first name", "body", "createdAt" }]`.

### POST /account/tickets/:reference/messages
`customer`. Body: `{ "message": "1-5000" }`. Reopens the ticket (`OPEN`). 201: ticket with messages. 409 ticket closed.

### GET /account/reviews
`customer`. 200:
```json
{ "items": [{ "id", "productId", "productName", "rating", "title", "body", "status": "PENDING|PUBLISHED|REJECTED", "moderationNote": null, "createdAt" }],
  "awaitingReview": [{ "orderItemId": "…", "orderNumber": "…", "productId": "slug", "name": "…", "image": "…" }] }
```

### POST /account/reviews
`customer`. Body: `{ "orderItemId": "uuid", "rating": 1-5, "title": "2-120", "body": "10-3000" }`.
Only the buyer of a delivered or collected item, one review per order line; published after admin moderation.
201: `{ id, status: "PENDING", rating, title, body, createdAt }`. 403 not bought, not delivered or cancelled; 409 already reviewed.

### GET /account/data-export
`customer`. Download my data (JSON attachment): profile, roles, addresses, wishlist, cart, orders with parcels and
history, payments, invoices list, tickets with messages, reviews, notifications and deletion requests.

### GET /account/delete-request
`customer`. 200: `{ "request": null | { "id", "status": "PENDING|COMPLETED|CANCELLED|REJECTED", "processAfter", "createdAt", "outcome" } }`.

### POST /account/delete-request
`customer`. Body: `{ "password": "current password", "reason": "optional" }`.
Creates a request processed after `retention.deletion_grace_days`. When processed: an account without orders is deleted;
otherwise personal data is removed and order, invoice and payment records are kept (anonymised, city and province only)
for `retention.financial_records_years`, and the account is disabled.
201: `{ "request": {…} }`. Errors: 422 wrong password; 409 already requested, or orders still on their way.

### DELETE /account/delete-request
`customer`. Cancels a pending request. 200: `{ "cancelled": true }`. 404 none pending.

---

## 6. Notifications (any signed-in user)

### GET /notifications
`signed in`. Query: `unread=true` (optional), `page`, `pageSize` (max 100).
200: paged `{ id, type, title, body, link, read, createdAt }` + `"unread": 3`.
`type` is the template key (for example `order.paid`); `link` is a frontend path such as `/account/orders/MTF-26-…`.

### POST /notifications/:id/read
`signed in`. 200: `{ "read": true }`. 404 not the user's.

### POST /notifications/read-all
`signed in`. 200: `{ "updated": 4 }`.

Notification templates (admin-editable, section 8): `order.placed` (in-app only by default), `order.paid`,
`order.payment_failed`, `order.expired`, `order.status_changed`, `order.cancelled`, `order.item_out_of_stock`,
`refund.processed`, `vendor.new_order`, `vendor.order_cancelled`, `support.reply`, `support.closed`,
`review.published`, `review.rejected`, `account.deletion_requested`. Emails go through the existing mail driver.

---

## 7. Vendor Central

Unpaid sub-orders (`PENDING_PAYMENT`, `PAYMENT_FAILED`) are never shown to vendors.

### GET /vendor/orders
`vendor`. Query: `view` = `all` (default) | `to_process` (paid, waiting for the vendor) | `open` | `done`; `status` (overrides `view`);
`q` (sub-order or tracking number); `page`; `pageSize` (max 100). 200: paged `VendorOrder`.

### GET /vendor/orders/:id
`vendor`. 200: `VendorOrder` + `"nextStatuses": [{ "status": "PROCESSING", "label": "Processing" }]` (empty for warehouse parcels). 404 not the vendor's.

### POST /vendor/orders/:id/status
`vendor`. Body: `{ "status": "PROCESSING", "reason": "optional", "courierReference": "optional waybill" }`.
Vendor-fulfilled parcels only, vendor moves only (see Statuses). The customer is notified.
200: `VendorOrder`. Errors: 403 warehouse parcel or a move the vendor may not make (message lists the allowed moves); 404; 409 the status changed meanwhile.

### POST /vendor/orders/:id/items/:itemId/cancel
`vendor`. Cannot supply an item. Body: `{ "quantity": optional (default all remaining), "reason": "default Out of stock" }`.
Allowed for vendor-fulfilled parcels in `PAYMENT_CONFIRMED`, `AWAITING_VENDOR_PROCESSING` or `PROCESSING`. The units are removed,
the product's stock is set to 0, the customer is refunded for those units (or the whole parcel, including its delivery share,
if nothing is left, in which case the parcel is cancelled), and the customer is notified.
200: `{ "cancelledQuantity": 1, "refund": 479, "subOrderCancelled": true, "order": VendorOrder }`. Errors: 409 too late or warehouse parcel; 422 quantity; 404.

### GET /vendor/invoices
`vendor`. 200: `{ "items": [Invoice] }` (own invoices).

### GET /vendor/invoices/:id/pdf
`vendor`. 200: PDF. 404 not the vendor's.

### GET /vendor/reports/sales
`vendor`. Same query and response as `GET /admin/reports/sales`, always limited to the vendor's own sales (`vendor` filter ignored;
`groupBy=vendor` becomes `day`). `format=csv` downloads CSV.

### GET /vendor/promotions
`vendor`. 200: `{ "items": [Promotion] }` (own promotions).

### POST /vendor/promotions
`vendor` (approved store). Body: `PromotionInput` (section 8). Vendors may only include their own live products and always fund their promotions.
201: `Promotion`. 403 store not approved; 422 invalid price or product.

### PUT /vendor/promotions/:id
`vendor`. Replaces an own promotion. 200: `Promotion`. 404.

### DELETE /vendor/promotions/:id
`vendor`. Switches an own promotion off. 204.

### GET /vendor/reviews
`vendor`. Published reviews of own products. 200: `{ "items": [{ id, productId, productName, rating, title, body, author, createdAt }] }`.

### GET /vendor/dashboard (Module 1, now with real figures)
`gross30` (paid sub-order totals, last 30 days), `orders30`, `toProcess` (up to 10:
`{ id, subOrderNumber, orderNumber, status, statusLabel, units, total, createdAt }`), `dailySales` (`[{ date, amount }]`, 30 days),
and `profile.rating` / `profile.reviewCount`. Wallet figures stay 0 until Module 4.

---

## 8. Admin

All admin changes are written to the audit log (who, when, before and after).

### Orders

#### GET /admin/orders
`orders.read`. Query: `status`, `paymentState`, `vendor` (slug or id), `q` (order number, email or tracking number),
`from`, `to` (`YYYY-MM-DD`, South African dates), `page`, `pageSize` (max 100).
200: paged `OrderSummary` + `email`, `customerName`, plus `"counts": { "PROCESSING": 3, … }` (all orders by status).

#### GET /admin/orders/:id
`orders.read`. `:id` = order UUID or number. 200: `OrderDetail` + `customer: { id, email, name, phone }`, `contact: { email, phone }`,
`pricingSnapshot` (rules used at checkout), and `subOrders: [VendorOrder + nextStatuses]` (every valid next status).

#### POST /admin/orders/:id/sub-orders/:subId/status
`orders.manage`. `:subId` = sub-order UUID or number. Body: `{ "status", "reason"?, "courierReference"? }`.
Any move the status engine allows; `CANCELLED` runs the full cancellation (stock back, refund if paid).
200: admin order detail. 409 invalid move.

#### POST /admin/orders/:id/cancel
`orders.manage`. Body: `{ "reason": "3-500", "subOrders": ["id or number"]? }` (omit for the whole order). No packing limit for staff.
200: admin order detail. 422 unknown parcel, nothing to cancel, or partial cancel of an unpaid order.

### Payments and refunds

#### GET /admin/payments
`payments.read`. Query: `status`, `q` (payment reference, PayFast id or order number), `page`, `pageSize`.
200: paged `Payment`:
```json
{ "id", "reference", "providerPaymentId", "orderNumber", "provider": "payfast", "mode": "mock|sandbox|live", "amount", "amountRefunded",
  "feeAmount", "status", "paymentMethod", "failureReason", "verifiedAt", "createdAt" }
```

#### GET /admin/payments/:id
`payments.read`. `:id` = UUID or reference. 200: `Payment` + `notifications` (every ITN:
`{ id, providerPaymentId, paymentStatus, result: "processed|duplicate|ignored|rejected", reason, sourceIp, simulated, payload, createdAt }`.
An ITN with a bad signature is logged but not linked to any payment, because its fields cannot be trusted)
and `refunds` (`Refund` = `{ id, reference, amount, reason, status: "PENDING|COMPLETED|FAILED", providerReference, failureReason, vendorOrderId, createdAt, completedAt }`).

#### POST /admin/payments/:id/refunds
`payments.refund`. Body: `{ "amount": 100, "reason": "3-500", "subOrder": "id or number"? }`. Sends a refund to PayFast
(immediately successful in mock mode). Cannot exceed what is left of the payment.
201: `Refund` (status `COMPLETED` or `FAILED` with `failureReason`). 409 payment not complete; 422 amount.

#### POST /admin/refunds/:id/retry
`payments.refund`. Sends a `FAILED` refund again. 200: `Refund`. 409 not failed.

### Coupons

`CouponInput`:
```json
{ "code": "SAVE50", "description": "optional", "type": "PERCENTAGE|FIXED", "value": 50, "maxDiscount": null, "minSpend": 500,
  "startsAt": "ISO", "endsAt": "ISO", "usageLimit": 100, "perCustomerLimit": 1,
  "fundedBy": "MARTIFY|VENDOR|SHARED", "vendorSharePct": 50, "vendor": "vendor slug (required unless MARTIFY)", "active": true }
```
`Coupon` response: the same fields plus `id`, `usedCount`, `vendor: { id, name } | null` and
`state`: `live`, `scheduled`, `expired`, `used_up` or `inactive`.

- `GET /admin/coupons` (`promotions.manage`): `{ "items": [Coupon] }`.
- `POST /admin/coupons`: 201 `Coupon`. 409 code exists; 422 above the settings limits or invalid dates.
- `PUT /admin/coupons/:id`: 200 `Coupon`. 422 `usageLimit` below uses so far.
- `DELETE /admin/coupons/:id`: switches it off (coupons are never deleted). 204.

### Promotions

`PromotionInput`:
```json
{ "type": "TODAYS_DEAL|ONE_DAY_ONLY|SPECIAL_OFFER", "title": "3-120", "description": "optional", "startsAt": "ISO", "endsAt": "ISO",
  "active": true, "fundedBy": "MARTIFY|VENDOR|SHARED (admin only)",
  "items": [{ "productId": "slug", "promoPrice": 749, "stockLimit": 20 }] }
```
One Day Only lasts 24 hours at most. Each promotion price must be below the current price and within
`promotions.max_promo_discount_percent`. Only live products.

`Promotion` response: `{ id, type, slug, typeLabel, title, description, startsAt, endsAt, active, fundedBy, vendor: {id,name}|null,
state: "live|scheduled|ended|inactive", items: [{ productId, name, normalPrice, promoPrice, stockLimit, sold }] }`.

- `GET /admin/promotions` (`promotions.manage`): `{ "items": [Promotion] }` (all, including vendors').
- `POST /admin/promotions`: 201. `PUT /admin/promotions/:id`: 200 (a vendor's promotion stays the vendor's). `DELETE /admin/promotions/:id`: switches off, 204.

### Reviews

- `GET /admin/reviews` (`reviews.moderate`). Query: `status` (`PENDING` default, `PUBLISHED`, `REJECTED`), `page`, `pageSize`.
  200: paged `{ id, productId, productName, vendorName, rating, title, body, status, moderationNote, author: { name, email }, verifiedPurchase: true, createdAt, moderatedAt }`.
- `PATCH /admin/reviews/:id`. Body: `{ "status": "PUBLISHED|REJECTED", "note": "required when rejecting" }`.
  Recalculates the product rating and review count, and notifies the customer. 200: `{ id, status, moderationNote, moderatedAt }`.

### Support tickets

- `GET /admin/support/tickets` (`support.manage`). Query: `status`, `q` (reference, subject, customer email, order number), `page`, `pageSize`.
  200: paged `{ id, reference, subject, category, status, orderNumber, customer: { name, email }, messageCount, createdAt, updatedAt, closedAt }` + `counts`.
- `GET /admin/support/tickets/:ref` (reference or UUID). 200: ticket + `customer: { id, name, email }` + `messages: [{ id, from, author, body, createdAt }]`.
- `POST /admin/support/tickets/:ref/reply`. Body: `{ "body": "1-5000", "close": false }`. Status becomes `AWAITING_CUSTOMER` (or `CLOSED`); customer notified. 200: ticket. 409 closed.
- `POST /admin/support/tickets/:ref/close`. 200: ticket. 409 already closed.

### Notification templates

- `GET /admin/notification-templates` (`notifications.manage`). 200: `{ "items": [{ key, name, description, subject, body, sendEmail, sendInApp, active, variables, updatedAt }] }`.
  `body` is plain text with `{{placeholder}}` fields; `variables` lists the placeholders the template may use.
- `PUT /admin/notification-templates/:key`. Body: `{ subject, body, sendEmail, sendInApp, active }` (all required). 422 unknown placeholder. 200: template.
- `POST /admin/notification-templates/:key/preview`. Body: any of `{ subject, body }`. 200: `{ subject, body }` filled with sample values `[name]`.

### Retail Points (basic)

`RetailPointInput`: `{ code, name, province (name or code), address, suburb?, city, postalCode? (4 digits), phone?, openingHours?, latitude?, longitude?, active }`.

- `GET /admin/retail-points` (`retailpoints.manage`): `{ "items": [RetailPoint] }` (including inactive).
- `POST /admin/retail-points`: 201 `RetailPoint`. 409 code exists; 422 unknown province.
- `PUT /admin/retail-points/:id`: 200 `RetailPoint`. (Switch off with `active: false`; Retail Points are not deleted.)

### Sales report

#### GET /admin/reports/sales
`reports.read`. Query: `from`, `to` (order date, `YYYY-MM-DD`), `vendor` (slug or id), `category` (slug, includes subcategories),
`status` (one sub-order status; default all paid statuses, so unpaid, failed and cancelled parcels are left out),
`groupBy` = `day` (default) | `month` | `vendor` | `category` | `status` | `product`, `format` = `json` | `csv`.

200:
```json
{ "filters": { "from", "to", "vendor", "category", "status", "groupBy" },
  "rows": [{ "key": "2026-12-19", "label": "2026-12-19", "orders": 3, "units": 5, "grossSales": 0, "discounts": 0, "netSales": 0,
             "vatIncluded": 0, "commission": 0, "vendorEarnings": 0 }],
  "totals": { "orders", "units", "grossSales", "discounts", "netSales", "vatIncluded", "commission", "vendorEarnings", "deliveryFees": 0 } }
```
`grossSales` = line amounts before coupons (after promotions); `discounts` = coupon discounts; `netSales` = paid for goods.
Cancelled units are taken out. `deliveryFees` is null when filtered by category. `format=csv` downloads the same rows and a total line.

### Data deletion requests

- `GET /admin/privacy/deletion-requests` (`privacy.manage`). Query: `status`, `page`, `pageSize`. 200: paged `{ id, userId, email, reason, status, processAfter, processedAt, outcome, createdAt }`.
- `POST /admin/privacy/deletion-requests/:id/process`: processes a pending request now. 200: request. 409 already handled.
- `POST /admin/privacy/deletion-requests/:id/reject`. Body: `{ "reason": "3-500" }`. 200: request. 409 already handled.

Background jobs also run `orders.expire-unpaid` every minute (cancels unpaid orders past their stock hold, releases stock and coupon uses)
and `privacy.process-deletions` daily at 02:45.

---

## 9. Development only: PayFast mock and ITN simulator

Mounted only when `NODE_ENV` is not `production` and (`PAYFAST_MODE=mock` or `PAYFAST_SIMULATOR=true`).
The API refuses to start in production with mock mode or the simulator on.

- `POST /dev/payfast/pay` (also `GET`): the mock payment page the checkout form posts to in mock mode. Buttons: Pay now, Payment fails, Cancel.
- `POST /dev/payfast/complete`: used by that page. Sends a signed ITN through the real ITN handler, then redirects (303) to the return or cancel URL.
- `POST /dev/payfast/itn`: test helper. Body: `{ "reference": "PAY-…", "status": "COMPLETE|FAILED|CANCELLED|PENDING", "amount"?: number, "badSignature"?: boolean, "pfPaymentId"?: "…" }`.
  Returns the handler's verdict: `{ "result": "processed|duplicate|ignored|rejected", "reason", "payload" }` with status 200 or 400.

## 10. Assumptions to confirm with Martin

- Delivery fee bands, free-delivery threshold, commission rates and coupon limits are placeholders in Settings.
- `delivery.fee_mode = per_order`: one delivery fee per checkout on the total weight, shared across parcels. Switch to `per_vendor` if Martin wants a fee per vendor parcel.
- Martify is not VAT registered by default (`tax.martify_vat_registered = false`), so the delivery fee carries no VAT.
- A vendor with both warehouse and own stock in one cart gets two parcels (one per fulfilment method).
- Stock is tracked per product; variants are options only (no stock per variant yet).
