import type { OrderStatus, Prisma, VendorOrder } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { env } from '../../config/env';
import { notify } from '../../services/notifications';
import { getSettings } from '../../services/settings';
import { CUSTOMER_CANCELLABLE, STATUS_LABEL, canTransition, deriveMasterStatus } from './status';
import { chooseWarehouse } from '../logistics/warehouse-choice';
import { createVendorPickup } from '../logistics/network';
import { commitReservations, releaseQuantity, releaseReservations, reserveLine } from './stock';
import { claimCouponUse, releaseCouponUse } from './promotions-service';
import { issueInvoice } from './invoices';
import { requestRefund } from './payfast';
import { fromCents, toCents } from './pricing';
import { newRefundReference, rand, SYSTEM, wasPaid, type Actor, type Tx } from './common';

/** Work to do after a transaction commits (emails and PayFast calls never run inside a transaction). */
interface AfterCommit {
  refunds: string[];
  notices: (() => Promise<void>)[];
}
const newAfter = (): AfterCommit => ({ refunds: [], notices: [] });

async function runAfter(after: AfterCommit) {
  for (const id of after.refunds) await processRefund(id).catch((err) => logger.error({ err, refundId: id }, 'refund processing failed'));
  for (const n of after.notices) await n().catch((err) => logger.error({ err }, 'notification failed'));
}

const orderLink = (orderNumber: string) => `${env.APP_URL}/account/orders/${orderNumber}`;

/** Recomputes the master order's status from its sub-orders and records a change. */
export async function refreshMasterStatus(tx: Tx, orderId: string, actor: Actor = SYSTEM, reason?: string) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { subOrders: { select: { status: true } } } });
  const next = deriveMasterStatus(order.subOrders.map((s) => s.status));
  if (next === order.status) return order.status;
  await tx.order.update({ where: { id: orderId }, data: { status: next, ...(next === 'CANCELLED' ? { cancelledAt: new Date() } : {}) } });
  await tx.orderStatusHistory.create({ data: { orderId, fromStatus: order.status, toStatus: next, actorId: actor.id, actorRole: actor.role, reason: reason ?? 'Derived from sub-order statuses' } });
  return next;
}

/**
 * Moves one sub-order to a new status if the engine allows it. The update is conditional on the
 * current status, so two people changing the same sub-order at once cannot both succeed.
 */
export async function transition(tx: Tx, sub: Pick<VendorOrder, 'id' | 'orderId' | 'status'>, to: OrderStatus, actor: Actor, reason?: string | null) {
  if (!canTransition(sub.status, to)) {
    throw conflict(`A sub-order cannot move from “${STATUS_LABEL[sub.status]}” to “${STATUS_LABEL[to]}”.`);
  }
  const { count } = await tx.vendorOrder.updateMany({ where: { id: sub.id, status: sub.status }, data: { status: to } });
  if (count !== 1) throw conflict('This order was changed by someone else. Refresh and try again.');
  await tx.orderStatusHistory.create({ data: { orderId: sub.orderId, vendorOrderId: sub.id, fromStatus: sub.status, toStatus: to, actorId: actor.id, actorRole: actor.role, reason: reason ?? null } });
  return { ...sub, status: to };
}

async function customerContact(tx: Tx | typeof prisma, orderId: string) {
  const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { customer: { include: { user: true } } } });
  return { order: o, userId: o.customer.userId, email: o.email, firstName: o.customer.user.firstName };
}

// ───────────────────────────── payment outcomes

export type PaymentOutcome = 'processed' | 'duplicate';

/**
 * PayFast confirmed the payment (called only from the verified ITN handler). Idempotent: the
 * payment row is switched to COMPLETE with a conditional update, so a repeated ITN does nothing.
 */
export async function confirmPayment(paymentId: string, data: { providerPaymentId: string | null; fee?: number | null; method?: string | null }): Promise<PaymentOutcome> {
  const after = newAfter();
  const outcome = await prisma.$transaction(async (tx) => {
    const { count } = await tx.payment.updateMany({
      where: { id: paymentId, status: { notIn: ['COMPLETE', 'REFUNDED', 'PARTIALLY_REFUNDED'] } },
      data: { status: 'COMPLETE', providerPaymentId: data.providerPaymentId, feeAmount: data.fee ?? null, paymentMethod: data.method ?? null, verifiedAt: new Date(), failureReason: null },
    });
    if (count !== 1) return 'duplicate' as const;
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    const order = await tx.order.findUniqueOrThrow({ where: { id: payment.orderId }, include: { subOrders: { include: { items: true } } } });

    if (wasPaid(order.paymentState)) {
      // Paid twice (e.g. two browser tabs): keep the first payment and refund this one.
      const r = await createRefund(tx, { orderId: order.id, paymentId, amountCents: toCents(payment.amount), reason: 'Duplicate payment for an order that was already paid', actor: SYSTEM });
      after.refunds.push(r.id);
      return 'processed' as const;
    }

    // Payment arrived after the order was cancelled (hold expired) or failed: take stock again if possible.
    const unpaid = order.subOrders.filter((s) => s.status === 'PENDING_PAYMENT');
    const failed = order.subOrders.filter((s) => s.status === 'PAYMENT_FAILED');
    if (unpaid.length === 0 && failed.length > 0) {
      try {
        await reReserve(tx, order.id);
      } catch (err) {
        logger.warn({ err, orderId: order.id }, 'late payment: stock no longer available, refunding');
        // Give back anything that was held before the shortage was found.
        await releaseReservations(tx, await tx.stockReservation.findMany({ where: { orderId: order.id, status: 'ACTIVE' } }), 'late_payment_no_stock');
      }
    }
    const fresh = await tx.vendorOrder.findMany({ where: { orderId: order.id } });
    const payable = fresh.filter((s) => s.status === 'PENDING_PAYMENT' || s.status === 'PAYMENT_FAILED');
    const hasStock = payable.length > 0 && (await tx.stockReservation.count({ where: { orderId: order.id, status: 'ACTIVE' } })) > 0;
    if (!hasStock) {
      await tx.order.update({ where: { id: order.id }, data: { paymentState: 'PAID', paidAt: new Date() } });
      const r = await createRefund(tx, { orderId: order.id, paymentId, amountCents: toCents(payment.amount), reason: 'Payment received after the order was cancelled', actor: SYSTEM });
      after.refunds.push(r.id);
      return 'processed' as const;
    }

    for (const sub of payable) {
      let s = sub.status === 'PAYMENT_FAILED' ? await transition(tx, sub, 'PENDING_PAYMENT', SYSTEM, 'Stock held again for a late payment') : sub;
      s = await transition(tx, s, 'PAYMENT_CONFIRMED', { id: null, role: 'PAYFAST' }, `PayFast payment ${data.providerPaymentId ?? ''} verified`.trim());
      if (sub.fulfilment === 'VENDOR') await transition(tx, s, 'AWAITING_VENDOR_PROCESSING', SYSTEM, 'Sent to the vendor');
    }
    await commitReservations(tx, order.id);
    await tx.order.update({ where: { id: order.id }, data: { paymentState: 'PAID', paidAt: new Date(), reservationExpiresAt: null } });
    for (const sub of order.subOrders) {
      for (const it of sub.items) {
        await tx.product.update({ where: { id: it.productId }, data: { soldCount: { increment: it.quantity } } });
        if (it.promotionItemId) await tx.promotionItem.update({ where: { id: it.promotionItemId }, data: { soldCount: { increment: it.quantity } } });
      }
      await issueInvoice(tx, sub.id);
    }
    // The bought items leave the cart.
    const cart = await tx.cart.findUnique({ where: { customerId: order.customerId } });
    if (cart) {
      const bought = order.subOrders.flatMap((s) => s.items.map((i) => ({ productId: i.productId, variantId: i.variantId })));
      for (const b of bought) await tx.cartItem.deleteMany({ where: { cartId: cart.id, productId: b.productId, variantId: b.variantId } });
    }
    await refreshMasterStatus(tx, order.id, { id: null, role: 'PAYFAST' });

    after.notices.push(async () => {
      const c = await customerContact(prisma, order.id);
      const s = await getSettings(['checkout.cooling_off_days']);
      const items = order.subOrders.flatMap((x) => x.items.map((i) => `${i.quantity} × ${i.name}  ${rand(i.lineTotal)}`)).join('\n');
      await notify('order.paid', c, {
        firstName: c.firstName, orderNumber: order.orderNumber, total: rand(order.total), items,
        deliveryMethod: order.deliveryMethod === 'HOME_DELIVERY' ? 'Home delivery' : 'Retail Point collection', orderLink: orderLink(order.orderNumber),
        coolingOffDays: s['checkout.cooling_off_days'] ?? 7,
      }, `/account/orders/${order.orderNumber}`);
      for (const sub of order.subOrders) {
        const v = await prisma.vendor.findUniqueOrThrow({ where: { id: sub.vendorId } });
        await notify('vendor.new_order', { userId: v.ownerUserId, email: v.email }, {
          vendorName: v.businessName, subOrderNumber: sub.subOrderNumber, itemCount: sub.items.reduce((n, i) => n + i.quantity, 0), total: rand(sub.total),
          fulfilment: sub.fulfilment === 'WAREHOUSE' ? 'Martify warehouse' : 'You pack and send', vendorLink: `${env.APP_URL}/vendor/orders`,
        }, `/vendor/orders/${sub.id}`);
      }
    });
    return 'processed' as const;
  }, { timeout: 30_000 });
  await runAfter(after);
  return outcome;
}

/** PayFast reported a failed or cancelled payment: release stock and the coupon use. Idempotent. */
export async function failPayment(paymentId: string, status: 'FAILED' | 'CANCELLED', reason: string): Promise<PaymentOutcome> {
  const after = newAfter();
  const outcome = await prisma.$transaction(async (tx) => {
    const { count } = await tx.payment.updateMany({ where: { id: paymentId, status: 'PENDING' }, data: { status, failureReason: reason } });
    if (count !== 1) return 'duplicate' as const;
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { order: { include: { subOrders: true } } } });
    const order = payment.order;
    if (wasPaid(order.paymentState)) return 'processed' as const;
    for (const sub of order.subOrders.filter((s) => s.status === 'PENDING_PAYMENT')) await transition(tx, sub, 'PAYMENT_FAILED', { id: null, role: 'PAYFAST' }, reason);
    await releaseReservations(tx, await tx.stockReservation.findMany({ where: { orderId: order.id, status: 'ACTIVE' } }), 'payment_failed');
    await releaseCouponUse(tx, order.id);
    await tx.order.update({ where: { id: order.id }, data: { paymentState: 'FAILED', reservationExpiresAt: null } });
    await refreshMasterStatus(tx, order.id, { id: null, role: 'PAYFAST' }, reason);
    after.notices.push(async () => {
      const c = await customerContact(prisma, order.id);
      await notify('order.payment_failed', c, { firstName: c.firstName, orderNumber: order.orderNumber }, `/account/orders/${order.orderNumber}`);
    });
    return 'processed' as const;
  });
  await runAfter(after);
  return outcome;
}

/** Holds stock again for an order whose earlier hold was released (payment retry or late payment). */
async function reReserve(tx: Tx, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { subOrders: { include: { items: { include: { product: { select: { name: true } } } } } }, retailPoint: { include: { province: true } } },
  });
  const s = await getSettings(['checkout.reservation_minutes']);
  const expiresAt = new Date(Date.now() + Number(s['checkout.reservation_minutes'] ?? 30) * 60_000);
  const province = (order.shippingAddress as { province?: string } | null)?.province ?? order.retailPoint?.province.name ?? null;
  for (const sub of order.subOrders.filter((x) => x.status === 'PAYMENT_FAILED')) {
    const live = sub.items.filter((it) => it.quantity - it.cancelledQty > 0);
    let warehouseId: string | null = null;
    if (sub.fulfilment === 'WAREHOUSE' && live.length) {
      const choice = await chooseWarehouse(tx, { province, lines: live.map((it) => ({ productId: it.productId, name: it.product.name, quantity: it.quantity - it.cancelledQty })) });
      warehouseId = choice.warehouseId;
      await tx.vendorOrder.update({ where: { id: sub.id }, data: { warehouseId } });
    }
    for (const it of live) await reserveLine(tx, { orderId, vendorOrderId: sub.id, orderItemId: it.id, productId: it.productId, productName: it.product.name, fulfilment: sub.fulfilment, quantity: it.quantity - it.cancelledQty, province, warehouseId, expiresAt });
  }
  if (order.couponId && !(await tx.couponRedemption.findFirst({ where: { orderId, active: true } }))) {
    if (!(await claimCouponUse(tx, order.couponId))) throw conflict('The coupon on this order is no longer available. Please place a new order.');
    await tx.couponRedemption.update({ where: { orderId }, data: { active: true } });
  }
  await tx.order.update({ where: { id: orderId }, data: { reservationExpiresAt: expiresAt } });
  return expiresAt;
}

/**
 * Customer retries payment for an unpaid order: stock is held again (fresh expiry) and the
 * same order is sent to PayFast with a new payment reference.
 */
export async function prepareRetry(orderId: string, actor: Actor, newReference: string) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { subOrders: true, payments: { orderBy: { createdAt: 'desc' } } } });
    if (wasPaid(order.paymentState)) throw conflict('This order is already paid.');
    const pending = order.payments.find((p) => p.status === 'PENDING');
    if (order.subOrders.every((s) => s.status === 'PENDING_PAYMENT') && pending) return pending; // still on hold: pay with the same reference
    if (!order.subOrders.some((s) => s.status === 'PAYMENT_FAILED')) throw conflict('This order can no longer be paid. Please place a new order.');
    await reReserve(tx, orderId);
    for (const sub of order.subOrders.filter((s) => s.status === 'PAYMENT_FAILED')) await transition(tx, sub, 'PENDING_PAYMENT', actor, 'Customer retried payment');
    await tx.order.update({ where: { id: orderId }, data: { paymentState: 'UNPAID' } });
    await refreshMasterStatus(tx, orderId, actor);
    return tx.payment.create({ data: { orderId, mode: env.PAYFAST_MODE, reference: newReference, amount: order.total } });
  });
}

/** Background job: cancels unpaid orders whose stock hold has expired and gives the stock back. */
export async function expireUnpaidOrders(now = new Date()) {
  const due = await prisma.order.findMany({ where: { paymentState: { in: ['UNPAID', 'FAILED'] }, reservationExpiresAt: { lt: now }, status: { in: ['PENDING_PAYMENT', 'PAYMENT_FAILED'] } }, select: { id: true } });
  let expired = 0;
  for (const { id } of due) {
    const after = newAfter();
    const done = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUniqueOrThrow({ where: { id }, include: { subOrders: true } });
      if (wasPaid(order.paymentState) || !order.reservationExpiresAt || order.reservationExpiresAt >= now) return false;
      for (const sub of order.subOrders.filter((s) => s.status === 'PENDING_PAYMENT' || s.status === 'PAYMENT_FAILED')) {
        await transition(tx, sub, 'CANCELLED', SYSTEM, 'Payment not received before the stock hold expired');
        await tx.vendorOrder.update({ where: { id: sub.id }, data: { cancelReason: 'Payment not received in time' } });
      }
      await releaseReservations(tx, await tx.stockReservation.findMany({ where: { orderId: id, status: 'ACTIVE' } }), 'expired');
      await releaseCouponUse(tx, id);
      await tx.payment.updateMany({ where: { orderId: id, status: 'PENDING' }, data: { status: 'CANCELLED', failureReason: 'Stock hold expired' } });
      await tx.order.update({ where: { id }, data: { reservationExpiresAt: null } });
      await refreshMasterStatus(tx, id, SYSTEM, 'Payment not received in time');
      after.notices.push(async () => {
        const c = await customerContact(prisma, id);
        await notify('order.expired', c, { firstName: c.firstName, orderNumber: order.orderNumber }, `/account/orders/${order.orderNumber}`);
      });
      return true;
    });
    if (done) expired += 1;
    await runAfter(after);
  }
  if (expired) logger.info({ expired }, 'expired unpaid orders released');
  return { expired };
}

// ───────────────────────────── cancellations

export interface CancelOptions {
  /** Sub-order ids to cancel; omit for the whole order. */
  subOrderIds?: string[];
  reason: string;
  actor: Actor;
  /** Customers may only cancel until packing starts. */
  byCustomer?: boolean;
}

/** Cancels a whole order or some of its sub-orders: stock back, coupon back (unpaid) or refund (paid). */
export async function cancelOrder(orderId: string, opts: CancelOptions) {
  const after = newAfter();
  const result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { subOrders: { include: { vendor: true, refunds: true } } } });
    const open = order.subOrders.filter((s) => s.status !== 'CANCELLED');
    const targets = opts.subOrderIds?.length ? open.filter((s) => opts.subOrderIds!.includes(s.id) || opts.subOrderIds!.includes(s.subOrderNumber)) : open;
    if (!targets.length) throw unprocessable('There is nothing left to cancel on this order.');
    if (opts.subOrderIds?.length && targets.length !== opts.subOrderIds.length) throw notFound('Sub-order');
    const paid = wasPaid(order.paymentState);
    if (!paid && targets.length !== open.length) throw unprocessable('An unpaid order can only be cancelled as a whole.');
    for (const sub of targets) {
      if (opts.byCustomer && !CUSTOMER_CANCELLABLE.includes(sub.status)) {
        throw conflict(`${sub.vendor.businessName} has started packing ${sub.subOrderNumber}, so it can no longer be cancelled. You can return it after delivery.`);
      }
      await transition(tx, sub, 'CANCELLED', opts.actor, opts.reason);
      await tx.vendorOrder.update({ where: { id: sub.id }, data: { cancelReason: opts.reason } });
      await releaseReservations(tx, await tx.stockReservation.findMany({ where: { vendorOrderId: sub.id, status: { in: ['ACTIVE', 'COMMITTED'] } } }), 'cancelled');
      if (paid) {
        const refunded = sub.refunds.filter((r) => r.status !== 'FAILED').reduce((s, r) => s + toCents(r.amount), 0);
        const due = toCents(sub.total) - refunded;
        if (due > 0) {
          const r = await createRefund(tx, { orderId, vendorOrderId: sub.id, amountCents: due, reason: `Cancelled: ${opts.reason}`, actor: opts.actor });
          after.refunds.push(r.id);
        }
      }
    }
    if (!paid) {
      await releaseCouponUse(tx, orderId);
      await tx.payment.updateMany({ where: { orderId, status: 'PENDING' }, data: { status: 'CANCELLED', failureReason: 'Order cancelled' } });
      await tx.order.update({ where: { id: orderId }, data: { reservationExpiresAt: null } });
    }
    await refreshMasterStatus(tx, orderId, opts.actor, opts.reason);
    after.notices.push(async () => {
      const c = await customerContact(prisma, orderId);
      const whole = targets.length === open.length;
      await notify('order.cancelled', c, {
        firstName: c.firstName, orderNumber: order.orderNumber, reason: opts.reason,
        what: whole ? 'Your order' : targets.map((t) => `Parcel ${t.subOrderNumber} (${t.vendor.businessName})`).join(', '),
        refundText: paid ? 'Your refund has been sent to your original payment method.' : '',
      }, `/account/orders/${order.orderNumber}`);
      if (paid) {
        for (const t of targets) await notify('vendor.order_cancelled', { userId: t.vendor.ownerUserId, email: t.vendor.email }, { vendorName: t.vendor.businessName, subOrderNumber: t.subOrderNumber, reason: opts.reason }, `/vendor/orders/${t.id}`);
      }
    });
    return { cancelled: targets.map((t) => t.subOrderNumber), refunds: after.refunds.length };
  }, { timeout: 30_000 });
  await runAfter(after);
  return result;
}

/**
 * Vendor cannot supply some units of a line (vendor-fulfilled only). The units are removed, the
 * product is marked out of stock, the customer is refunded for them, and the sub-order is
 * cancelled if nothing is left.
 */
export async function vendorCancelItem(vendorOrderId: string, itemId: string, quantity: number | undefined, reason: string, actor: Actor) {
  const after = newAfter();
  const result = await prisma.$transaction(async (tx) => {
    const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, include: { items: true, order: true, vendor: true, refunds: true } });
    if (sub.fulfilment !== 'VENDOR') throw conflict('Warehouse-fulfilled orders are handled by the Martify warehouse.');
    if (!['PAYMENT_CONFIRMED', 'AWAITING_VENDOR_PROCESSING', 'PROCESSING'].includes(sub.status)) throw conflict('Items can only be cancelled before the parcel is handed to the courier.');
    const item = sub.items.find((i) => i.id === itemId);
    if (!item) throw notFound('Order item');
    const remaining = item.quantity - item.cancelledQty;
    const qty = quantity ?? remaining;
    if (qty < 1 || qty > remaining) throw unprocessable(`You can cancel between 1 and ${remaining} of this item.`);
    const { count } = await tx.orderItem.updateMany({ where: { id: item.id, cancelledQty: item.cancelledQty }, data: { cancelledQty: { increment: qty } } });
    if (count !== 1) throw conflict('This item was changed by someone else. Refresh and try again.');
    await releaseQuantity(tx, item.id, qty, 'vendor_out_of_stock', { restock: false });
    // The vendor has none left: stop selling it until they update the stock.
    await tx.product.update({ where: { id: item.productId }, data: { stockQuantity: 0 } });
    await tx.orderStatusHistory.create({ data: { orderId: sub.orderId, vendorOrderId: sub.id, fromStatus: sub.status, toStatus: sub.status, actorId: actor.id, actorRole: actor.role, reason: `Out of stock: ${qty} × ${item.name}. ${reason}`.trim() } });

    const fresh = await tx.orderItem.findMany({ where: { vendorOrderId: sub.id } });
    const nothingLeft = fresh.every((i) => i.cancelledQty >= i.quantity);
    const lineCents = Math.round((toCents(item.lineTotal) * qty) / item.quantity);
    let refundCents = lineCents;
    if (nothingLeft) {
      await transition(tx, sub, 'CANCELLED', actor, 'All items out of stock');
      await tx.vendorOrder.update({ where: { id: sub.id }, data: { cancelReason: 'Out of stock' } });
      const refunded = sub.refunds.filter((r) => r.status !== 'FAILED').reduce((s, r) => s + toCents(r.amount), 0);
      refundCents = toCents(sub.total) - refunded;
    }
    if (wasPaid(sub.order.paymentState) && refundCents > 0) {
      const r = await createRefund(tx, { orderId: sub.orderId, vendorOrderId: sub.id, amountCents: refundCents, reason: `Out of stock: ${qty} × ${item.name}`, actor });
      after.refunds.push(r.id);
    }
    await refreshMasterStatus(tx, sub.orderId, actor);
    after.notices.push(async () => {
      const c = await customerContact(prisma, sub.orderId);
      await notify('order.item_out_of_stock', c, {
        firstName: c.firstName, orderNumber: sub.order.orderNumber, vendorName: sub.vendor.businessName, quantity: qty, itemName: item.name,
        refundText: refundCents > 0 ? `We have refunded ${rand(fromCents(refundCents))} to your original payment method.` : '',
      }, `/account/orders/${sub.order.orderNumber}`);
    });
    return { cancelledQuantity: qty, refund: fromCents(refundCents), subOrderCancelled: nothingLeft };
  });
  await runAfter(after);
  return result;
}

/** Status change by a vendor or Martify staff, with the customer told about it. */
export async function changeStatus(vendorOrderId: string, to: OrderStatus, actor: Actor, reason?: string | null, extra: { courierReference?: string | null } = {}) {
  if (to === 'CANCELLED') {
    const sub = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId } });
    await cancelOrder(sub.orderId, { subOrderIds: [sub.id], reason: reason || 'Cancelled by Martify', actor });
    return prisma.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId } });
  }
  const after = newAfter();
  const updated = await prisma.$transaction(async (tx) => {
    const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, include: { order: true, vendor: true } });
    await transition(tx, sub, to, actor, reason);
    if (extra.courierReference !== undefined) await tx.vendorOrder.update({ where: { id: sub.id }, data: { courierReference: extra.courierReference } });
    await refreshMasterStatus(tx, sub.orderId, actor);
    after.notices.push(async () => {
      const c = await customerContact(prisma, sub.orderId);
      await notify('order.status_changed', c, {
        firstName: c.firstName, orderNumber: sub.order.orderNumber, subOrderNumber: sub.subOrderNumber, vendorName: sub.vendor.businessName,
        status: STATUS_LABEL[to], trackingNumber: sub.trackingNumber, orderLink: orderLink(sub.order.orderNumber),
      }, `/account/orders/${sub.order.orderNumber}`);
    });
    return tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId } });
  });
  await runAfter(after);
  // The vendor says the parcel is ready: ask the courier to collect it (never fails the status change).
  if (to === 'READY_FOR_COURIER_COLLECTION') await createVendorPickup(vendorOrderId);
  return updated;
}

// ───────────────────────────── refunds

export interface RefundInput {
  orderId: string;
  vendorOrderId?: string | null;
  paymentId?: string;
  amountCents: number;
  reason: string;
  actor: Actor;
}

/** Records a refund (PENDING) against the order's completed payment; PayFast is called after commit. */
export async function createRefund(tx: Tx, r: RefundInput) {
  const payment = r.paymentId
    ? await tx.payment.findUniqueOrThrow({ where: { id: r.paymentId } })
    : await tx.payment.findFirst({ where: { orderId: r.orderId, status: { in: ['COMPLETE', 'PARTIALLY_REFUNDED'] } }, orderBy: { createdAt: 'asc' } });
  if (!payment) throw conflict('This order has no completed payment to refund.');
  const committed = await tx.refund.aggregate({ where: { paymentId: payment.id, status: { in: ['PENDING', 'COMPLETED'] } }, _sum: { amount: true } });
  const left = toCents(payment.amount) - toCents(committed._sum.amount ?? 0);
  if (r.amountCents <= 0) throw unprocessable('Enter a refund amount above zero.');
  if (r.amountCents > left) throw unprocessable(`Only ${rand(fromCents(left))} of this payment can still be refunded.`);
  return tx.refund.create({
    data: { reference: newRefundReference(), paymentId: payment.id, orderId: r.orderId, vendorOrderId: r.vendorOrderId ?? null, amount: fromCents(r.amountCents), reason: r.reason.slice(0, 500), createdById: r.actor.id },
  });
}

/** Sends a pending refund to PayFast and updates the payment and order. Safe to call again for a FAILED refund. */
export async function processRefund(refundId: string) {
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId }, include: { payment: true, order: { include: { customer: { include: { user: true } } } } } });
  if (refund.status === 'COMPLETED') return refund;
  if (refund.status === 'FAILED') await prisma.refund.update({ where: { id: refund.id }, data: { status: 'PENDING', failureReason: null } });
  const res = await requestRefund(refund.payment.providerPaymentId ?? refund.payment.reference, toCents(refund.amount), refund.reason);
  if (!res.ok) {
    return prisma.refund.update({ where: { id: refund.id }, data: { status: 'FAILED', failureReason: res.message ?? 'Refund failed' } });
  }
  const done = await prisma.$transaction(async (tx) => {
    const r = await tx.refund.update({ where: { id: refund.id }, data: { status: 'COMPLETED', providerReference: res.providerReference ?? null, completedAt: new Date() } });
    const pay = await tx.payment.update({ where: { id: refund.paymentId }, data: { amountRefunded: { increment: refund.amount } } });
    const full = toCents(pay.amountRefunded) >= toCents(pay.amount);
    await tx.payment.update({ where: { id: pay.id }, data: { status: full ? 'REFUNDED' : 'PARTIALLY_REFUNDED' } });
    // The order's payment state follows its first verified payment; refunding a duplicate payment does not change it.
    const primary = await tx.payment.findFirst({ where: { orderId: refund.orderId, verifiedAt: { not: null } }, orderBy: { verifiedAt: 'asc' } });
    if (!primary || primary.id === pay.id) {
      await tx.order.update({ where: { id: refund.orderId }, data: { paymentState: full ? 'REFUNDED' : 'PARTIALLY_REFUNDED' } });
    }
    return r;
  });
  const u = refund.order.customer.user;
  await notify('refund.processed', { userId: u.id, email: refund.order.email }, { firstName: u.firstName, orderNumber: refund.order.orderNumber, amount: rand(refund.amount) }, `/account/orders/${refund.order.orderNumber}`);
  return done;
}

export type { Prisma };
