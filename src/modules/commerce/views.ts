import type { Prisma } from '@prisma/client';
import { num } from '../../lib/http';
import { wasPaid } from './common';
import { CUSTOMER_CANCELLABLE, DELIVERED_STATUSES, labelFor } from './status';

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
      events: { where: { visible: true }, orderBy: { createdAt: 'asc' as const } },
      retailPointParcel: { select: { status: true, readyAt: true, holdUntil: true } },
    },
  },
} satisfies Prisma.OrderInclude;

export type OrderFull = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
type History = OrderFull['history'][number];

/** An order handled only by Martify warehouses uses the warehouse wording ("Ready for the courier"). */
const fulfilmentOf = (subs: { fulfilment: string }[]) => (subs.length > 0 && subs.every((x) => x.fulfilment === 'WAREHOUSE') ? 'WAREHOUSE' : 'VENDOR');
const historyView = (h: History, fulfilment = 'VENDOR') => ({ status: h.toStatus, label: labelFor(h.toStatus, fulfilment), from: h.fromStatus, at: h.createdAt.toISOString(), reason: h.reason, by: h.actorRole });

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
    statusLabel: labelFor(o.status, fulfilmentOf(o.subOrders)),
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
        statusLabel: labelFor(s.status, s.fulfilment),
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
        history: s.history.map((h) => historyView(h, s.fulfilment)),
        deliveredAt: s.deliveredAt?.toISOString() ?? null,
        events: s.events.map((e) => ({ type: e.type, message: e.message, location: e.location, at: e.createdAt.toISOString() })),
        collection: s.retailPointParcel ? { status: s.retailPointParcel.status, readyAt: s.retailPointParcel.readyAt?.toISOString() ?? null, collectBy: s.retailPointParcel.holdUntil?.toISOString() ?? null } : null,
      };
    }),
    history: o.history.map((h) => historyView(h, fulfilmentOf(o.subOrders))),
    payments: o.payments.map((p) => ({ reference: p.reference, status: p.status, amount: num(p.amount), refunded: num(p.amountRefunded), mode: p.mode, createdAt: p.createdAt.toISOString(), verifiedAt: p.verifiedAt?.toISOString() ?? null })),
    refunds: o.refunds.map((r) => ({ reference: r.reference, amount: num(r.amount), status: r.status, reason: r.reason, createdAt: r.createdAt.toISOString(), completedAt: r.completedAt?.toISOString() ?? null })),
  };
}

export const orderListInclude = {
  subOrders: { select: { id: true, status: true, fulfilment: true, vendor: { select: { businessName: true } }, items: { select: { quantity: true, imageUrl: true, name: true } } } },
} satisfies Prisma.OrderInclude;

export function orderSummaryView(o: Prisma.OrderGetPayload<{ include: typeof orderListInclude }>) {
  const items = o.subOrders.flatMap((s) => s.items);
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    status: o.status,
    statusLabel: labelFor(o.status, fulfilmentOf(o.subOrders)),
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

interface MoneyItem { quantity: number; cancelledQty: number; lineSubtotal: unknown; couponDiscount: unknown; vatAmount: unknown; lineTotal: unknown; commissionAmount: unknown; vendorAmount: unknown }
interface MoneyParcel { status: string; total: unknown; deliveryFee: unknown; items: MoneyItem[] }

/**
 * What a parcel is worth right now: only the units that were not cancelled. A cancelled parcel is worth R0.00
 * and the whole amount shows as refunded; a part-cancelled parcel counts the remaining items (and keeps its delivery fee).
 */
export function liveParcelMoney(s: MoneyParcel, paid = true) {
  const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
  const originalPaid = cents(s.total);
  const allGone = s.status === 'CANCELLED' || s.items.every((i) => i.quantity - i.cancelledQty <= 0);
  const sum = { subtotal: 0, discount: 0, vat: 0, goods: 0, commission: 0, vendor: 0 };
  if (!allGone) {
    for (const i of s.items) {
      const share = i.quantity ? (i.quantity - i.cancelledQty) / i.quantity : 0;
      sum.subtotal += Math.round(cents(i.lineSubtotal) * share);
      sum.discount += Math.round(cents(i.couponDiscount) * share);
      sum.vat += Math.round(cents(i.vatAmount) * share);
      sum.goods += Math.round(cents(i.lineTotal) * share);
      sum.commission += Math.round(cents(i.commissionAmount) * share);
      sum.vendor += Math.round(cents(i.vendorAmount) * share);
    }
  }
  const delivery = allGone ? 0 : cents(s.deliveryFee);
  const customerPaid = allGone ? 0 : sum.goods + delivery;
  return {
    subtotal: sum.subtotal / 100, discount: sum.discount / 100, vatIncluded: sum.vat / 100, commission: sum.commission / 100, vendorAmount: sum.vendor / 100,
    deliveryFee: delivery / 100, customerPaid: customerPaid / 100, goodsTotal: sum.goods / 100,
    refunded: paid ? Math.max(0, originalPaid - customerPaid) / 100 : 0,
  };
}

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
    statusLabel: labelFor(s.status, s.fulfilment),
    fulfilment: s.fulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
    warehouse: s.warehouse,
    trackingNumber: s.trackingNumber,
    courierReference: s.courierReference,
    deliveryMethod: s.order.deliveryMethod,
    destination: s.order.deliveryMethod === 'RETAIL_POINT'
      ? { type: 'retail_point', retailPoint: s.order.retailPoint }
      : { type: 'home', recipient: addr?.recipient ?? `${s.order.customer.user.firstName} ${s.order.customer.user.lastName[0] ?? ''}.`, suburb: addr?.suburb ?? null, city: addr?.city ?? null, province: addr?.province ?? null },
    weightKg: num(s.weightKg),
    money: (() => {
      const live = liveParcelMoney(s, s.order.paymentState !== 'UNPAID' && s.order.paymentState !== 'FAILED');
      const cancelledAll = live.customerPaid === 0 && Number(s.total) > 0;
      return {
        subtotal: live.subtotal,
        discount: live.discount,
        discountFundedByVendor: cancelledAll ? 0 : num(s.discountVendor),
        discountFundedByMartify: cancelledAll ? 0 : num(s.discountMartify),
        vatIncluded: live.vatIncluded,
        commission: live.commission,
        vendorAmount: live.vendorAmount,
        deliveryFee: live.deliveryFee,
        customerPaid: live.customerPaid,
        refunded: live.refunded,
        originalCustomerPaid: num(s.total),
      };
    })(),
    cancelReason: s.cancelReason,
    invoice: s.invoice,
    items: s.items.map((i) => ({ ...itemView(i, false), commissionRate: num(i.commissionRate), commission: num(i.commissionAmount), vendorAmount: num(i.vendorAmount) })),
    history: s.history.map((h) => ({ status: h.toStatus, label: labelFor(h.toStatus, s.fulfilment), from: h.fromStatus, at: h.createdAt.toISOString(), reason: h.reason, by: h.actorRole })),
  };
}
