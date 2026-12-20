# Staff training: step by step

Each exercise uses the test accounts on a test copy, password `Martify#Test2026`. Do not train on live data.

## A. Finance admin (45 minutes)
1. Sign in as finance.admin@martify.test (code from the test mailbox). Open **Finance Dashboard**, press **Run reconciliation**. Expected: balanced.
2. Open **Payouts**, **Create payout run**. Pick Ubuntu Home & Tech: check the three columns add up to Net.
3. **Approve run**, read the box, confirm. Open a statement, **Mark paid**, first with an empty reference (see the error), then with `TEST123`.
4. Open **Business Reports**, run Sales by vendor for the last 30 days, download Excel, compare the total.
5. Open **Audit Logs** and find your payout actions.

## B. Marketplace admin (45 minutes)
1. Review a pending vendor (**Vendors**): open documents, approve or reject with a reason.
2. Approve a product in **Products & Approvals**.
3. Open an order, follow its parcels in **Shipments**.
4. **Returns**: approve a return request. **Data Retention**: press **Preview what would be removed**.

## C. Warehouse picker (30 minutes)
Sign in as picker.gp@martify.test. Pick an order to its bin, pack it, weigh it. Dispatch it. Check it on **Manifests**.

## D. Retail Point operator (30 minutes)
Sign in as retailpoint.rosebank@martify.test. Receive a parcel. Collect order MTF-26-DEMO01 with code `123456`. Try a wrong code to see the block message. Open **Earnings**.

## E. Delivery partner (20 minutes)
Sign in as driver@martify.test. Open a task, press I have picked it up, I am on the way, then Save delivery. Open **Earnings**.

## F. Customer support (30 minutes)
Answer a ticket. Process a delete-account request after reading what it keeps. Explain a refund to a customer: where the money goes (wallet or original payment) and the 3 to 10 business days for cards.

## Test at the end of any training
Ask the trainee: where do I see why a report total is trusted (green box)? What do I do if the box is red (stop, tell the developer)? Where is every money change recorded (Audit Logs)?
