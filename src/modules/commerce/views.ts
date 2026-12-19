import type { Prisma } from '@prisma/client';
import { num } from '../../lib/http';
import { wasPaid } from './common';
import { CUSTOMER_CANCELLABLE, DELIVERED_STATUSES, STATUS_LABEL } from './status';

/** Prisma includes and response shapes for orders (customer, vendor and admin views). */

export const historyInclude = { orderBy: { createdAt: 'asc' as const } };

export const orderInclude = {
  retailPoint: true,
  payments: { orderBy: { createdAt: 'asc' as const } },
  refunds: { orderBy: { createdAt: 'asc' as const } },
  history: { where: { vendorOrderId: null }, orderBy: { createdAt: 'asc' as const } },
  subOrders: {
    orderBy: { subOrderNumber: 'asc' as const },
    include: {
      vendor: { select: { id: true, slug: true, businessName: true, vatRegistered: true } },
      items: { include: { product: { select: { slug: true } }, review: { select: { id: true, status: true } } } },
      history: historyInclude,
      invoice: { select: { id: true, invoiceNumber: true } },
    },
  },
} satisfies Prisma.OrderInclude;

export type OrderFull = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
type History = OrderFull['history'][number];

const historyView = (h: History) => ({ status: h.toStatus, label: STATUS_LABEL[h.toStatus], from: h.fromStatus, at: h.createdAt.toISOString(), reason: h.reason, by: h.actorRole });

function retailPointView(rp: OrderFull['retailPoint']) {
  return rp ? { id: rp.id, code: rp.code, name: rp.name, address: rp.address, suburb: rp.suburb, city: rp.city, openingHours: rp.openingHours, phone: rp.phone } : null;
}

export function itemView(i: OrderFull['subOrders'][number]['items'][number], delivered: boolean) {
  return {
    id: i.id,
    productId: i.product.slug,
    productUuid: i.productId,
    name: i.name,
    sku: i.sku,
    image: i.imageUrl,
    variantOptions: i.variantOptions,
    quantity: i.quantity,
    cancelledQuantity: i.cancelledQty,
    listUnitPrice: num(i.listUnitPrice),
    unitPrice: num(i.unitPrice),
    promoDiscount: num(i.promoDiscount),
    couponDiscount: num(i.couponDiscount),
    lineTotal: num(i.lineTotal),
    vatIncluded: num(i.vatAmount),
    weightKg: num(i.weightKg),
    review: i.review ? { id: i.review.id, status: i.review.status } : null,
    canReview: delivered && !i.review && i.cancelledQty < i.quantity,
  };
}

/** The customer's view of one order (also used by staff). */
export function orderDetailView(o: OrderFull) {
  const paid = wasPaid(o.paymentState);
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    status: o.status,
    statusLabel: STATUS_LABEL[o.status],
    paymentState: o.paymentState,
    placedAt: o.createdAt.toISOString(),
    paidAt: o.paidAt?.toISOString() ?? null,
    cancelledAt: o.cancelledAt?.toISOString() ?? null,
    payBy: !wasPaid(o.paymentState) ? (o.reservationExpiresAt?.toISOString() ?? null) : null,
    email: o.email,
    deliveryMethod: o.deliveryMethod,
    shippingAddress: o.shippingAddress,
    retailPoint: retailPointView(o.retailPoint),
    subtotal: num(o.subtotal),
    discount: num(o.discountTotal),
    couponCode: o.couponCode,
    deliveryFee: num(o.deliveryFee),
    vatIncluded: num(o.vatTotal),
    total: num(o.total),
    totalWeightKg: num(o.totalWeightKg),
    canPay: !paid && o.subOrders.some((s) => s.status === 'PENDING_PAYMENT' || s.status === 'PAYMENT_FAILED'),
    canCancel: o.subOrders.some((s) => CUSTOMER_CANCELLABLE.includes(s.status)) && (paid || o.subOrders.every((s) => s.status === 'CANCELLED' || CUSTOMER_CANCELLABLE.includes(s.status))),
    parcels: o.subOrders.map((s) => {
      const delivered = DELIVERED_STATUSES.includes(s.status);
      return {
        id: s.id,
        subOrderNumber: s.subOrderNumber,
        vendor: { id: s.vendor.slug, name: s.vendor.businessName },
        fulfilment: s.fulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
        trackingNumber: s.trackingNumber,
        courierReference: s.courierReference,
        status: s.status,
        statusLabel: STATUS_LABEL[s.status],
        subtotal: num(s.subtotal),
        discount: num(s.discount),
        deliveryFee: num(s.deliveryFee),
        vatIncluded: num(s.vatAmount),
        total: num(s.total),
        weightKg: num(s.weightKg),
        cancelReason: s.cancelReason,
        canCancel: CUSTOMER_CANCELLABLE.includes(s.status) && paid,
        invoice: s.invoice,
        items: s.items.map((i) => itemView(i, delivered)),
        history: s.history.map(historyView),
      };
    }),
    history: o.history.map(historyView),
    payments: o.payments.map((p) => ({ reference: p.reference, status: p.status, amount: num(p.amount), refunded: num(p.amountRefunded), mode: p.mode, createdAt: p.createdAt.toISOString(), verifiedAt: p.verifiedAt?.toISOString() ?? null })),
    refunds: o.refunds.map((r) => ({ reference: r.reference, amount: num(r.amount), status: r.status, reason: r.reason, createdAt: r.createdAt.toISOString(), completedAt: r.completedAt?.toISOString() ?? null })),
  };
}

export const orderListInclude = {
  subOrders: { select: { id: true, status: true, vendor: { select: { businessName: true } }, items: { select: { quantity: true, imageUrl: true, name: true } } } },
} satisfies Prisma.OrderInclude;

export function orderSummaryView(o: Prisma.OrderGetPayload<{ include: typeof orderListInclude }>) {
  const items = o.subOrders.flatMap((s) => s.items);
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    status: o.status,
    statusLabel: STATUS_LABEL[o.status],
    paymentState: o.paymentState,
    placedAt: o.createdAt.toISOString(),
    deliveryMethod: o.deliveryMethod,
    total: num(o.total),
    itemCount: items.reduce((n, i) => n + i.quantity, 0),
    parcelCount: o.subOrders.length,
    vendors: [...new Set(o.subOrders.map((s) => s.vendor.businessName))],
    images: items.map((i) => i.imageUrl).filter(Boolean).slice(0, 4),
  };
}

export const vendorOrderInclude = {
  order: { select: { orderNumber: true, createdAt: true, paidAt: true, deliveryMethod: true, shippingAddress: true, paymentState: true, retailPoint: { select: { code: true, name: true, city: true } }, customer: { select: { user: { select: { firstName: true, lastName: true } } } } } },
  items: { include: { product: { select: { slug: true } }, review: { select: { id: true, status: true } } } },
  history: historyInclude,
  invoice: { select: { id: true, invoiceNumber: true } },
  warehouse: { select: { code: true, name: true } },
} satisfies Prisma.VendorOrderInclude;

type VendorOrderFull = Prisma.VendorOrderGetPayload<{ include: typeof vendorOrderInclude }>;

/** A vendor's view of its own sub-order: what to send, where, and its money split (no customer contact details). */
export function vendorOrderView(s: VendorOrderFull) {
  const addr = s.order.shippingAddress as { recipient?: string; city?: string; province?: string; suburb?: string } | null;
  return {
    id: s.id,
    subOrderNumber: s.subOrderNumber,
    orderNumber: s.order.orderNumber,
    placedAt: s.order.createdAt.toISOString(),
    paidAt: s.order.paidAt?.toISOString() ?? null,
    status: s.status,
    statusLabel: STATUS_LABEL[s.status],
    fulfilment: s.fulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
    warehouse: s.warehouse,
    trackingNumber: s.trackingNumber,
    courierReference: s.courierReference,
    deliveryMethod: s.order.deliveryMethod,
    destination: s.order.deliveryMethod === 'RETAIL_POINT'
      ? { type: 'retail_point', retailPoint: s.order.retailPoint }
      : { type: 'home', recipient: addr?.recipient ?? `${s.order.customer.user.firstName} ${s.order.customer.user.lastName[0] ?? ''}.`, suburb: addr?.suburb ?? null, city: addr?.city ?? null, province: addr?.province ?? null },
    weightKg: num(s.weightKg),
    money: {
      subtotal: num(s.subtotal),
      discount: num(s.discount),
      discountFundedByVendor: num(s.discountVendor),
      discountFundedByMartify: num(s.discountMartify),
      vatIncluded: num(s.vatAmount),
      commission: num(s.commissionAmount),
      vendorAmount: num(s.vendorAmount),
      deliveryFee: num(s.deliveryFee),
      customerPaid: num(s.total),
    },
    cancelReason: s.cancelReason,
    invoice: s.invoice,
    items: s.items.map((i) => ({ ...itemView(i, false), commissionRate: num(i.commissionRate), commission: num(i.commissionAmount), vendorAmount: num(i.vendorAmount) })),
    history: s.history.map((h) => ({ status: h.toStatus, label: STATUS_LABEL[h.toStatus], from: h.fromStatus, at: h.createdAt.toISOString(), reason: h.reason, by: h.actorRole })),
  };
}
