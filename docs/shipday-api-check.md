# Shipday API check

Martin uses Shipday only (planning doc, question 15). This note records what the Shipday API offers
for Martify, what is confirmed from the public documentation, and what must still be checked with a
real Shipday account before Module 3 (logistics) is built. No Shipday call is made in Modules 1 and 2.

Sources (checked December 2026):
- Webhooks: https://docs.shipday.com/reference/shipday-webhoks
- Order status update: https://docs.shipday.com/reference/order-status-update-2
- API reference index: https://docs.shipday.com/reference

## 1. Account and key

- The API key comes from the Shipday dashboard (Integrations > API key) of Martin's account.
- It is read only from the `SHIPDAY_API_KEY` environment variable. It is never written in code, logs or the database.
- **To confirm:** the exact authorisation header. The documentation examples send the key in the
  `Authorization` header (Basic scheme). Confirm with one read-only call (list carriers) on the real account.
- **To confirm:** which Shipday plan Martin has, because API access, webhooks and the number of
  drivers depend on the plan.

## 2. Endpoints Martify needs

| Need in Martify | Shipday endpoint | Status |
|---|---|---|
| Create a delivery job for a sub-order (home delivery, or warehouse to DC to Retail Point legs) | Insert order | Documented |
| Change address, time or items | Edit order | Documented |
| Cancel a job when a sub-order is cancelled | Delete order | Documented |
| Read one job or search jobs | Retrieve / query orders | Documented |
| Tell Shipday a parcel is ready for collection | Ready to pickup | Documented |
| Assign or unassign a driver | Assign / unassign order | Documented |
| Driver list for the delivery partner screens | Carriers | Documented |
| Customer tracking link | Order delivery progress (tracking) | Documented |
| Third-party on-demand courier | On-demand delivery | Documented, depends on area and plan |
| Status changes pushed to Martify | Webhooks | Documented (below) |

Each Martify sub-order has its own tracking number (`MTR…`) and an empty `courierReference`.
Module 3 stores the Shipday order id in `courierReference` and sends the Martify tracking number as
Shipday's order number, so either side can find the job.

## 3. Webhooks

Shipday can call one URL per account. The webhook may carry a token header (up to 32 characters)
that we set in the dashboard. Module 3 will expose `POST /api/v1/webhooks/shipday`, check that token
with a constant-time comparison, log every call, and ignore repeats (idempotent by order id + event + time).

Events listed in the documentation:

`ORDER_INSERTED`, `ORDER_ASSIGNED`, `ORDER_UNASSIGNED`, `ORDER_ACCEPTED_AND_STARTED`, `ORDER_PIKEDUP`
(Shipday's spelling), `ORDER_PIKEDUP_REMOVED`, `ORDER_ONTHEWAY`, `ORDER_ONTHEWAY_REMOVED`,
`ORDER_COMPLETED`, `ORDER_FAILED`, `ORDER_INCOMPLETE`, `ORDER_DELETE`, `ORDER_POD_UPLOAD`.

The payload includes `order_status` (`NOT_ASSIGNED`, `STARTED`, `PICKED_UP`, `READY_TO_DELIVER`,
`ALREADY_DELIVERED`, `INCOMPLETE`, `FAILED_DELIVERY`), the order details, pickup and delivery
locations, carrier details, times in milliseconds and `podUrls` (proof-of-delivery photos and signature).

## 4. Proposed status mapping (Module 3)

| Shipday event | Martify sub-order status |
|---|---|
| `ORDER_PIKEDUP` from a vendor | `COLLECTED_FROM_VENDOR` |
| `ORDER_ONTHEWAY` (last leg to customer) | `OUT_FOR_DELIVERY` |
| `ORDER_COMPLETED` (home delivery) | `DELIVERED` (proof of delivery stored from `podUrls`) |
| `ORDER_COMPLETED` (leg to a Retail Point) | `RECEIVED_AT_RETAIL_POINT` (confirmed by the Retail Point scan) |
| `ORDER_FAILED` / `ORDER_INCOMPLETE` | `DELIVERY_FAILED` |
| `ORDER_DELETE` | no change; logged for staff |

All moves still go through the Martify status engine, so an event that does not fit the current
status is logged and ignored instead of corrupting the order.

## 5. Open questions for the real account

1. Confirm the auth header with one read-only call.
2. There is no dedicated "failure reason" field in the webhook payload. Check whether the driver's
   note or the `INCOMPLETE` event carries the reason, so customers can see why a delivery failed.
3. Confirm webhook retry behaviour (how often, for how long) and whether calls are signed beyond the token.
4. Confirm whether one Shipday order can have several legs (vendor to warehouse to DC to Retail Point),
   or whether Martify creates one Shipday order per leg (current assumption: one per leg).
5. Get Shipday's price list per distance or weight. The delivery fee table in Settings
   (`delivery.weight_bands`) holds placeholder values until then.
6. Rate limits for the API key.
