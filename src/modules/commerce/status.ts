import type { OrderStatus } from '@prisma/client';

/**
 * Order status engine (specification H1 plus Payment failed, Delivery failed, Returned to
 * sender, Partially returned and Partially refunded). Statuses live on the vendor sub-order;
 * the master order's status is derived from its sub-orders with deriveMasterStatus().
 */

/** Lifecycle order, used for labels, filters and to pick the "least advanced" status of a mixed order. */
export const STATUS_ORDER: OrderStatus[] = [
  'PENDING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CONFIRMED', 'AWAITING_VENDOR_PROCESSING', 'PROCESSING',
  'READY_FOR_COURIER_COLLECTION', 'COLLECTED_FROM_VENDOR', 'RECEIVED_AT_WAREHOUSE', 'PICKING', 'PACKED',
  'DISPATCHED_TO_DC', 'RECEIVED_AT_DC', 'DISPATCHED_TO_RETAIL_POINT', 'RECEIVED_AT_RETAIL_POINT', 'READY_FOR_COLLECTION',
  'OUT_FOR_DELIVERY', 'DELIVERY_FAILED', 'RETURNED_TO_SENDER', 'DELIVERED', 'COLLECTED_BY_CUSTOMER',
  'RETURN_REQUESTED', 'RETURN_IN_TRANSIT', 'PARTIALLY_RETURNED', 'RETURNED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'CANCELLED',
];

export const STATUS_LABEL: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Pending payment',
  PAYMENT_CONFIRMED: 'Payment confirmed',
  AWAITING_VENDOR_PROCESSING: 'Awaiting vendor processing',
  PROCESSING: 'Processing',
  READY_FOR_COURIER_COLLECTION: 'Ready for collection by courier',
  COLLECTED_FROM_VENDOR: 'Collected from vendor',
  RECEIVED_AT_WAREHOUSE: 'Received at warehouse',
  PICKING: 'Picking',
  PACKED: 'Packed',
  DISPATCHED_TO_DC: 'Dispatched to DC',
  RECEIVED_AT_DC: 'Received at DC',
  DISPATCHED_TO_RETAIL_POINT: 'Dispatched to Retail Point',
  RECEIVED_AT_RETAIL_POINT: 'Received at Retail Point',
  READY_FOR_COLLECTION: 'Ready for collection',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  COLLECTED_BY_CUSTOMER: 'Collected by customer',
  RETURN_REQUESTED: 'Return requested',
  RETURN_IN_TRANSIT: 'Return in transit',
  RETURNED: 'Returned',
  REFUNDED: 'Refunded',
  CANCELLED: 'Cancelled',
  PAYMENT_FAILED: 'Payment failed',
  DELIVERY_FAILED: 'Delivery failed',
  RETURNED_TO_SENDER: 'Returned to sender',
  PARTIALLY_RETURNED: 'Partially returned',
  PARTIALLY_REFUNDED: 'Partially refunded',
};

/**
 * The wording for a parcel, which depends on who handles it. A warehouse parcel that has been
 * dispatched to a home address waits for the courier, then is picked up by the courier.
 * `staff` is the wording for warehouse screens; the default is for customers.
 */
export function labelFor(status: OrderStatus, fulfilment: 'WAREHOUSE' | 'VENDOR' | string, audience: 'customer' | 'staff' = 'customer'): string {
  if (fulfilment === 'WAREHOUSE') {
    if (status === 'READY_FOR_COURIER_COLLECTION') return audience === 'staff' ? 'Waiting for courier' : 'Ready for the courier';
    if (status === 'COLLECTED_FROM_VENDOR') return 'Picked up by courier';
  }
  return STATUS_LABEL[status];
}

/** Allowed next statuses for each status. Anything not listed is refused. */
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING_PAYMENT: ['PAYMENT_CONFIRMED', 'PAYMENT_FAILED', 'CANCELLED'],
  PAYMENT_FAILED: ['PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'CANCELLED'],
  PAYMENT_CONFIRMED: ['AWAITING_VENDOR_PROCESSING', 'PICKING', 'CANCELLED'],
  AWAITING_VENDOR_PROCESSING: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['READY_FOR_COURIER_COLLECTION', 'CANCELLED'],
  READY_FOR_COURIER_COLLECTION: ['COLLECTED_FROM_VENDOR', 'PROCESSING'],
  COLLECTED_FROM_VENDOR: ['RECEIVED_AT_WAREHOUSE', 'RECEIVED_AT_DC', 'OUT_FOR_DELIVERY'],
  RECEIVED_AT_WAREHOUSE: ['PICKING'],
  PICKING: ['PACKED', 'CANCELLED'],
  PACKED: ['DISPATCHED_TO_DC', 'READY_FOR_COURIER_COLLECTION', 'OUT_FOR_DELIVERY'],
  DISPATCHED_TO_DC: ['RECEIVED_AT_DC'],
  RECEIVED_AT_DC: ['DISPATCHED_TO_RETAIL_POINT', 'OUT_FOR_DELIVERY'],
  DISPATCHED_TO_RETAIL_POINT: ['RECEIVED_AT_RETAIL_POINT'],
  RECEIVED_AT_RETAIL_POINT: ['READY_FOR_COLLECTION'],
  READY_FOR_COLLECTION: ['COLLECTED_BY_CUSTOMER', 'RETURNED_TO_SENDER'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'DELIVERY_FAILED'],
  DELIVERY_FAILED: ['OUT_FOR_DELIVERY', 'RECEIVED_AT_DC', 'RETURNED_TO_SENDER'],
  RETURNED_TO_SENDER: ['REFUNDED', 'PARTIALLY_REFUNDED'],
  DELIVERED: ['RETURN_REQUESTED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  COLLECTED_BY_CUSTOMER: ['RETURN_REQUESTED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
  RETURN_REQUESTED: ['RETURN_IN_TRANSIT', 'DELIVERED', 'COLLECTED_BY_CUSTOMER'],
  RETURN_IN_TRANSIT: ['RETURNED', 'PARTIALLY_RETURNED'],
  PARTIALLY_RETURNED: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  RETURNED: ['REFUNDED', 'PARTIALLY_REFUNDED'],
  PARTIALLY_REFUNDED: ['REFUNDED'],
  REFUNDED: [],
  CANCELLED: [],
};

export const canTransition = (from: OrderStatus, to: OrderStatus) => TRANSITIONS[from].includes(to);

/** The customer may cancel a sub-order until packing starts (vendor processing or warehouse picking). */
export const CUSTOMER_CANCELLABLE: OrderStatus[] = ['PENDING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CONFIRMED', 'AWAITING_VENDOR_PROCESSING'];

/** Changes a vendor may make on its own vendor-fulfilled sub-orders (other moves belong to Martify staff and Module 3). */
export const VENDOR_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  AWAITING_VENDOR_PROCESSING: ['PROCESSING'],
  PROCESSING: ['READY_FOR_COURIER_COLLECTION'],
  READY_FOR_COURIER_COLLECTION: ['PROCESSING'],
};

/** Payment has been received for these statuses (used by reports and invoices). */
export const PAID_STATUSES: OrderStatus[] = STATUS_ORDER.filter((s) => !['PENDING_PAYMENT', 'PAYMENT_FAILED', 'CANCELLED'].includes(s));

/** Delivered to the customer (reviews are allowed from here). */
export const DELIVERED_STATUSES: OrderStatus[] = ['DELIVERED', 'COLLECTED_BY_CUSTOMER', 'RETURN_REQUESTED', 'RETURN_IN_TRANSIT', 'PARTIALLY_RETURNED', 'RETURNED', 'PARTIALLY_REFUNDED', 'REFUNDED'];

/** Status of the master order from its sub-orders' statuses. */
export function deriveMasterStatus(subStatuses: OrderStatus[]): OrderStatus {
  if (subStatuses.length === 0) return 'PENDING_PAYMENT';
  const active = subStatuses.filter((s) => s !== 'CANCELLED');
  if (active.length === 0) return 'CANCELLED';
  const unique = [...new Set(active)];
  if (unique.length === 1) {
    // A refunded sub-order next to a cancelled one is still only part of the order.
    return unique[0] === 'REFUNDED' && active.length < subStatuses.length ? 'PARTIALLY_REFUNDED' : unique[0];
  }
  if (active.includes('PENDING_PAYMENT')) return 'PENDING_PAYMENT';
  if (active.some((s) => s === 'REFUNDED' || s === 'PARTIALLY_REFUNDED')) return 'PARTIALLY_REFUNDED';
  if (active.some((s) => s === 'RETURN_REQUESTED' || s === 'RETURN_IN_TRANSIT' || s === 'RETURNED' || s === 'PARTIALLY_RETURNED')) {
    return active.every((s) => ['RETURNED', 'PARTIALLY_RETURNED'].includes(s)) ? 'PARTIALLY_RETURNED' : 'RETURN_REQUESTED';
  }
  if (active.every((s) => s === 'DELIVERED' || s === 'COLLECTED_BY_CUSTOMER')) return 'DELIVERED';
  // Mixed progress: the order is only as far along as its least advanced parcel.
  return active.reduce((min, s) => (STATUS_ORDER.indexOf(s) < STATUS_ORDER.indexOf(min) ? s : min), active[0]);
}

/** Customer-facing order groups (My Orders tabs and the dashboard count). Every status belongs to exactly one group. */
export const ACTIVE_STATUSES: OrderStatus[] = PAID_STATUSES.filter((s) => !DELIVERED_STATUSES.includes(s) && s !== 'RETURNED_TO_SENDER');
export const ORDER_GROUPS: Record<'active' | 'awaiting_payment' | 'delivered' | 'cancelled', OrderStatus[]> = {
  active: ACTIVE_STATUSES,
  awaiting_payment: ['PENDING_PAYMENT'],
  delivered: DELIVERED_STATUSES,
  cancelled: ['CANCELLED', 'PAYMENT_FAILED', 'RETURNED_TO_SENDER'],
};
