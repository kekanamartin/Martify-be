# Module 2 test checklist

Manual tests for cart, checkout, payment, orders, vendor and admin screens. Run them locally (see
`frontend/README.md`, "Run the full flow locally") or on staging. Mark each line Pass or Fail, with a note for every Fail.
Check on a phone (360 px wide) and on desktop.

Accounts (all use the password `Martify#Test2026`):

| Role | Email |
| --- | --- |
| Customer | customer@martify.test |
| Vendor, VAT registered | vendor.ubuntu@martify.test, vendor.coastal@martify.test |
| Vendor, not VAT registered | vendor.karoo@martify.test |
| Admin (email code after password) | superadmin@martify.test, marketplace.admin@martify.test, finance.admin@martify.test |

Staff codes arrive by email. Locally open `http://localhost:4000/api/v1/dev/outbox?to=<email>` to read the newest code.
For a brand-new customer, register a new account at `/register`.

Test products: Ubuntu "Fluted Stoneware Vase", Karoo "Rooibos Linen Tea Towels (Set of 3)", Coastal "Mop and Bucket Set",
low stock: "Hardwood Garden Trowel" (Karoo) and "Clear Packing Tape (6 Rolls)" (Coastal), variants: "Waffle Organic Cotton Throw" (Colour Oat or Charcoal).
Coupons: `WELCOME10` (10%, minimum R300), `SAVE50` (R50 off over R500), `UBUNTU15`, `KAROO20`, `EXPIRED5` (expired).

Automated part (must pass first):

- [ ] `npm test` in backend/ passes.
- [ ] `npm run lint` and `npm run build` in frontend/ finish without errors.

## 1. Cart and guest-cart merge

- [ ] Signed out, add the vase to the cart. The cart icon shows 1. Reload: still 1 (kept in the browser).
- [ ] Change quantity with + and -; remove an item; "Undo" brings it back. The totals change each time.
- [ ] Add the Waffle Throw without choosing a colour on the product page: you must pick a colour first.
- [ ] Sign in as `customer@martify.test` (use "Sign in to check out" from the cart). The guest items are in the account cart and the browser copy is cleared.
- [ ] Sign out and in again: the cart is the same (it lives on the server).
- [ ] Add more than the stock (Hardwood Garden Trowel, stock 3): the quantity is limited and a clear message shows.
- [ ] A brand-new customer sees an empty cart and a 0 count (the count badge is hidden at 0).

## 2. Wishlist

- [ ] Signed out, tap the heart: you are asked to sign in. The header wishlist badge is hidden.
- [ ] In the browser tools (Application, Local storage) there is no wishlist key for a signed-out visitor.
- [ ] Signed in, save a product. The header badge shows 1. Open `/account/wishlist`: the product is there. Remove it: badge disappears.
- [ ] A brand-new customer sees "empty" on the wishlist page.

## 3. Coupons

- [ ] `WELCOME10` with a cart over R300: discount shown (maximum R200).
- [ ] Cart under R300 with `WELCOME10`: message about the minimum spend.
- [ ] `SAVE50` with a cart under R500: refused with the minimum spend message; over R500: R50 off and VAT adjusts.
- [ ] `EXPIRED5`: "This coupon has expired."
- [ ] `NOPE`: "This coupon code is not valid."
- [ ] `UBUNTU15` discounts only the Ubuntu items. A guest sees "Sign in to use a coupon code".

## 4. Checkout totals

- [ ] Home delivery with a small cart (under R1 000): the fee follows the weight band (shown per parcel).
- [ ] Cart over R1 000: delivery is free; the cart shows the free-delivery progress bar before that.
- [ ] Retail Point collection: choose a Retail Point; the collection fee shows; the order summary updates.
- [ ] VAT line appears only for Ubuntu and Coastal items (VAT registered). Karoo items show no VAT.
- [ ] The final amount on the checkout page equals the total at PayFast and on the order confirmation page.
- [ ] Paying is not possible before the Terms box is ticked. The cooling-off text is visible.
- [ ] Add a new delivery address at checkout (try an empty form: field errors show), then choose it.

## 5. Three-vendor cart becomes one order with three sub-orders

- [ ] Cart with one product each from Ubuntu, Karoo and Coastal. The cart groups them as three parcels.
- [ ] Place the order and pay (test 6). The confirmation shows one order number and three parcels (`-1`, `-2`, `-3`) with separate tracking numbers.
- [ ] `/account/orders/<number>` lists the three parcels. Each vendor sees only their own parcel (test 16).

## 6. PayFast mock payment, confirmed only by the server

- [ ] On "Pay", the mock PayFast page opens. Press "Pay now": you return to `/payment/result` and see "Checking your payment" first, then "Payment successful".
- [ ] The order shows as paid only after the server check (the result page polls the server; it never decides by itself).
- [ ] Open `/payment/result?order=<number>` for an unpaid order directly: it does not say "paid".
- [ ] Admin, Payments: the payment is `complete` and the PayFast notification (ITN) is listed as verified.
- [ ] Cart is empty after a successful payment.

## 7. Failed or cancelled payment

- [ ] At the mock page press "Payment fails": the result page says "Payment failed". The cart still holds the items.
- [ ] At the mock page press "Cancel": the same.
- [ ] The order shows "Payment failed" in My Orders; "Try paying again" works and a second payment can succeed.
- [ ] Stock of the product goes back (check the product page "In stock" count and the vendor inventory).

## 8. Two customers buy the last item

- [ ] Karoo "Hardwood Garden Trowel" has 3 left. Customer A (customer@martify.test) puts 3 in the cart and goes to the PayFast page without paying (stock is reserved).
- [ ] Customer B (a second registered customer) tries to buy 1: refused with a clear "not enough stock" message.
- [ ] Customer A cancels at PayFast: the stock is released and customer B can now buy.
- [ ] (Also covered by the automated test "never sells the last units twice".)

## 9. Vendor processing and time-stamped history

- [ ] Sign in as `vendor.karoo@martify.test`. `/vendor/orders` lists only Karoo parcels ("To process", "In progress", "Completed", "All").
- [ ] Open a parcel "Awaiting vendor processing". Press "Processing", then "Ready for collection by courier" (a courier waybill number is optional).
- [ ] The status history shows every step with date, time (South African time) and who did it.
- [ ] The customer sees the same history on the order page and on Track Order, and receives a notification.
- [ ] A parcel fulfilled by the Martify warehouse (Coastal) has no processing buttons for the vendor.

## 10. Cancellation

- [ ] Customer: open an order with a parcel "Awaiting vendor processing". "Cancel this parcel" asks for a reason and refunds; the parcel shows Cancelled and stock returns.
- [ ] Customer: a parcel that is already Processing or later has no cancel button.
- [ ] Vendor: open a parcel, press "Out of stock", choose the item and a reason. The item is cancelled, stock is set to 0, the customer is refunded and notified. If it was the last item the parcel is Cancelled.

## 11. Invoice PDF

- [ ] After a paid order, `/account/invoices` lists one invoice per parcel. Download the PDF.
- [ ] The Ubuntu and Coastal invoices are "Tax invoice" with VAT lines. The Karoo invoice has no VAT lines.
- [ ] The same PDF opens from the order detail page and from the admin order.

## 12. Support ticket and verified-buyer review

- [ ] `/account/tickets/new`: create a ticket linked to an order. Admin, Customer Support: reply. The customer sees the reply and a notification. Close the ticket: the customer can no longer reply.
- [ ] `/account/reviews`: a review can be written only for items that were delivered. Items not delivered show no review button.
- [ ] (To get a delivered item, sign in as admin, open the order and move each parcel through the statuses to Delivered.)
- [ ] The review waits for moderation. Admin, Reviews: approve it. It shows on the product page with the rating summary.
- [ ] Reject a review with a reason: it does not show on the product page.

## 13. Public Track Order

- [ ] Signed out, open `/track-order`. Enter the order number and the email used at checkout: parcels, tracking numbers and history show.
- [ ] A wrong email or number shows "We could not find an order with those details" (it does not say which part is wrong).
- [ ] The page shows no phone number or full address.

## 14. Today's Deals, One Day Only, Special Offers, Retail Points

- [ ] `/deals/today`, `/deals/one-day-only` and `/special-offers` show only live promotions with their end time. One Day Only shows a countdown and "left".
- [ ] The three Home page sections show the same promotions. Empty ones are hidden.
- [ ] Vendor (Pricing & Promos): create a promotion on an own product. Admin: deactivate it. It disappears from the storefront.
- [ ] `/retail-points` lists only active Retail Points (not the closed Bloemfontein kiosk). Search by suburb works. "Collect my orders here" selects it for checkout.
- [ ] Admin, Retail Points: add a Retail Point; it shows in the locator. Edit it and mark it inactive: it disappears.

## 15. Sales reports and CSV

- [ ] Vendor (`/vendor/reports`): pick a date range and "By day" / "By product". Totals match the parcels. "Download CSV" downloads a file with the same totals.
- [ ] Admin (`/admin/reports`): the same, with a vendor filter. Cancelled units and unpaid orders are not counted.
- [ ] VAT in the report counts only VAT-registered vendors.

## 16. Permissions

- [ ] A vendor cannot open another vendor's parcel: change the id in `/vendor/orders/<id>` to a parcel of another vendor: "not found".
- [ ] A customer cannot open another customer's order (`/account/orders/<number>`): "not found".
- [ ] A customer opening `/vendor` or `/admin` sees "You do not have access to this area".
- [ ] A vendor opening `/admin` sees the same.
- [ ] Finance Admin sees Payments and Reports; Marketplace Admin sees Orders, Reviews and Support (each role sees only its own menu items).
- [ ] Without signing in, `GET /api/v1/vendor/orders` and `GET /api/v1/account/orders` return 401.

## 17. Account pages for a brand-new customer

- [ ] Dashboard, My Orders, Invoices, Notifications, Support, My reviews, Wishlist, Delivery addresses all show an empty state with 0 counts and no sample data.
- [ ] Wallet, Returns and Refund History say "Coming later (Module 4)" and show no sample money or order data.
- [ ] Profile: change name; change password (old sessions stop); "Download my data" downloads a file; "Request deletion" can be cancelled.
