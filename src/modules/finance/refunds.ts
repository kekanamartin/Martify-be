import type { Prisma, VendorOrder } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { conflict, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { notify } from '../../services/notifications';
import { requestRefund } from '../commerce/payfast';
import { fromCents, toCents } from '../commerce/pricing';
import { newRefundReference, rand, SYSTEM, wasPaid, type Actor, type Tx } from '../commerce/common';
import { W, bucketForParcel, credit, debit, moneyOut, post, type Leg } from './ledger';
import { shareOf } from './commissions';
import { audit } from '../../services/audit';

/**
 * The one refund engine. Returns, cancellations, out-of-stock items, disputes and manual refunds all
 * come through createRefund, so every refund has the same guards, the same ledger entries and the
 * same audit trail.
 *  - Items path: refund units of order items. The goods share already contains the coupon discount
 *    (lines are stored net of it); the delivery fee follows the share of goods refunded.
 *  - Amount path: refund an amount against a parcel (or the order). The vendor's share follows the
 *    parcel's own ratio, and whatever is left on the parcel is taken in full on the last refund.
 *  - Unallocated: a payment that was never used for an order (duplicate or too late) is sent back.
 */

export interface RefundInput {
  orderId: string;
  vendorOrderId?: string | null;
  paymentId?: string;
  /** Amount path. */
  amountCents?: number;
  /** Items path. */
  items?: { orderItemId: string; quantity: number }[];
  /** Items path: refund the delivery fee share too. */
  includeDelivery?: boolean;
  reason: string;
  actor: Actor;
  returnRequestId?: string | null;
  disputeId?: string | null;
  /** A payment that is not used for the order: nothing is taken from vendors. */
  unallocated?: boolean;
  /** Forces the destination for this refund (otherwise the setting decides). */
  destination?: 'ORIGINAL' | 'WALLET';
}

interface ItemPart { orderItemId: string; quantity: number; goods: number; vendor: number; commission: number }
interface Part { sub: VendorOrder; goods: number; delivery: number; vendor: number; commission: number; items: ItemPart[] }

const live = { status: { in: ['PENDING', 'COMPLETED'] as ('PENDING' | 'COMPLETED')[] } };

/** Takes money out of a wallet, first from what is still pending for the parcel and then from what is available. */
async function takeFrom(tx: Tx, wallet: ReturnType<typeof W.vendor>, who: 'vendor' | 'martify', subId: string, cents: number, memo: string): Promise<Leg[]> {
  if (cents === 0) return [];
  if (cents < 0) return [credit(wallet, 'AVAILABLE', -cents, memo, subId)];
  const pend = Math.max(0, await bucketForParcel(tx, wallet, 'PENDING', subId));
  const fromPending = Math.min(cents, pend);
  const legs: Leg[] = [];
  if (fromPending > 0) legs.push(debit(wallet, 'PENDING', fromPending, memo, subId));
  if (cents - fromPending > 0) legs.push(debit(wallet, 'AVAILABLE', cents - fromPending, memo, subId));
  void who;
  return legs;
}

export async function createRefund(tx: Tx, r: RefundInput) {
  if (r.amountCents === undefined && !r.items?.length) throw unprocessable('Say what to refund: an amount or the items.');
  const order = await tx.order.findUniqueOrThrow({ where: { id: r.orderId }, include: { subOrders: { include: { items: true }, orderBy: { subOrderNumber: 'asc' } } } });
  const s = await getSettings(['returns.refund_destination', 'returns.card_refund_days']);

  // ───────── unallocated payments (duplicate, late): refund the payment itself
  if (r.unallocated) {
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: r.paymentId! } });
    const committed = await tx.refund.aggregate({ where: { paymentId: payment.id, ...live }, _sum: { amount: true } });
    const left = toCents(payment.amount) - toCents(committed._sum.amount ?? 0);
    const cents = r.amountCents ?? left;
    if (cents <= 0 || cents > left) throw unprocessable(`Only ${rand(fromCents(left))} of this payment can still be refunded.`);
    return tx.refund.create({
      data: { reference: newRefundReference(), paymentId: payment.id, orderId: order.id, amount: fromCents(cents), destination: 'UNALLOCATED', reason: r.reason.slice(0, 500), createdById: r.actor.id },
    });
  }

  if (!wasPaid(order.paymentState)) throw conflict('This order has no completed payment to refund.');

  // ───────── what is refunded, parcel by parcel
  const prior = await tx.refund.findMany({ where: { orderId: order.id, destination: { not: 'UNALLOCATED' }, ...live }, include: { items: true } });
  const refundedBySub = (subId: string) => prior.filter((p) => p.vendorOrderId === subId);
  const parts: Part[] = [];

  if (r.items?.length) {
    const asked = new Map<string, number>();
    for (const i of r.items) asked.set(i.orderItemId, (asked.get(i.orderItemId) ?? 0) + i.quantity);
    const bySub = new Map<string, ItemPart[]>();
    for (const [itemId, qty] of asked) {
      const sub = order.subOrders.find((x) => x.items.some((i) => i.id === itemId));
      const it = sub?.items.find((i) => i.id === itemId);
      if (!sub || !it) throw unprocessable('One of the items is not part of this order.');
      if (r.vendorOrderId && sub.id !== r.vendorOrderId) throw unprocessable('One of the items is not part of this parcel.');
      const done = prior.flatMap((p) => p.items).filter((x) => x.orderItemId === itemId).reduce((n, x) => n + x.quantity, 0);
      const left = it.quantity - it.cancelledQty - done;
      if (!Number.isInteger(qty) || qty < 1) throw unprocessable('Refund quantities must be whole numbers above zero.');
      if (qty > left) throw unprocessable(`Only ${left} of “${it.name}” can still be refunded.`);
      const before = it.cancelledQty + done;
      const list = bySub.get(sub.id) ?? [];
      list.push({
        orderItemId: itemId, quantity: qty, goods: shareOf(toCents(it.lineTotal), it.quantity, before, qty), vendor: shareOf(toCents(it.vendorAmount), it.quantity, before, qty),
        commission: shareOf(toCents(it.commissionAmount), it.quantity, before, qty),
      });
      bySub.set(sub.id, list);
    }
    for (const [subId, list] of bySub) {
      const sub = order.subOrders.find((x) => x.id === subId)!;
      const goods = list.reduce((n, x) => n + x.goods, 0);
      let delivery = 0;
      if (r.includeDelivery && toCents(sub.deliveryFee) > 0) {
        const goodsTotal = toCents(sub.total) - toCents(sub.deliveryFee);
        const goodsBefore = refundedBySub(subId).reduce((n, p) => n + toCents(p.goodsAmount), 0);
        delivery = shareOf(toCents(sub.deliveryFee), goodsTotal, goodsBefore, goods);
        const deliveryBefore = refundedBySub(subId).reduce((n, p) => n + toCents(p.deliveryAmount), 0);
        delivery = Math.min(delivery, toCents(sub.deliveryFee) - deliveryBefore);
      }
      parts.push({ sub, goods, delivery, vendor: list.reduce((n, x) => n + x.vendor, 0), commission: list.reduce((n, x) => n + x.commission, 0), items: list });
    }
  } else {
    let left = r.amountCents!;
    if (left <= 0) throw unprocessable('Enter a refund amount above zero.');
    const subs = r.vendorOrderId ? order.subOrders.filter((x) => x.id === r.vendorOrderId) : order.subOrders;
    if (!subs.length) throw unprocessable('That parcel is not part of this order.');
    for (const sub of subs) {
      if (left <= 0) break;
      const before = refundedBySub(sub.id);
      const subLeft = toCents(sub.total) - before.reduce((n, p) => n + toCents(p.amount), 0);
      const take = Math.min(left, Math.max(0, subLeft));
      if (take <= 0) continue;
      const vendorLeft = toCents(sub.vendorAmount) - before.reduce((n, p) => n + toCents(p.vendorReverse), 0);
      const vendor = take >= subLeft ? vendorLeft : Math.round((take * toCents(sub.vendorAmount)) / toCents(sub.total));
      parts.push({ sub, goods: take, delivery: 0, vendor: Math.max(0, Math.min(vendor, vendorLeft)), commission: 0, items: [] });
      left -= take;
    }
    if (left > 0) {
      const room = r.amountCents! - left;
      throw unprocessable(`Only ${rand(fromCents(room))} of this ${r.vendorOrderId ? 'parcel' : 'order'} can still be refunded.`);
    }
  }

  const total = parts.reduce((n, p) => n + p.goods + p.delivery, 0);
  if (total <= 0) throw unprocessable('Nothing to refund.');
  // Over-refund guards: the parcel and the whole order can never be refunded for more than was paid.
  for (const p of parts) {
    const done = refundedBySub(p.sub.id).reduce((n, x) => n + toCents(x.amount), 0);
    if (done + p.goods + p.delivery > toCents(p.sub.total)) throw unprocessable(`Parcel ${p.sub.subOrderNumber} cannot be refunded for more than ${rand(p.sub.total)}.`);
  }
  const orderDone = prior.reduce((n, x) => n + toCents(x.amount), 0);
  if (orderDone + total > toCents(order.total)) throw unprocessable(`Only ${rand(fromCents(toCents(order.total) - orderDone))} of this order can still be refunded.`);

  // ───────── where the money goes: the original method, or the wallet
  const payments = await tx.payment.findMany({ where: { orderId: order.id, status: { in: ['COMPLETE', 'PARTIALLY_REFUNDED', 'REFUNDED'] }, amount: { gt: 0 } }, orderBy: { verifiedAt: 'asc' } });
  const payment = r.paymentId ? payments.find((p) => p.id === r.paymentId) ?? null : payments[0] ?? null;
  const walletPaid = toCents(order.walletAmount);
  const walletBack = prior.reduce((n, x) => n + toCents(x.walletAmount), 0);
  const cardBack = prior.filter((x) => x.paymentId).reduce((n, x) => n + toCents(x.amount) - toCents(x.walletAmount), 0);
  const cardCap = payment ? Math.max(0, toCents(payment.amount) - cardBack) : 0;
  const walletCap = Math.max(0, walletPaid - walletBack);
  const destination = r.destination ?? ((s['returns.refund_destination'] as string | undefined) === 'WALLET' ? 'WALLET' : 'ORIGINAL');
  const days = Number(s['returns.card_refund_days'] ?? 180);
  const tooOld = payment?.verifiedAt ? Date.now() - payment.verifiedAt.getTime() > days * 86_400_000 : false;
  let wallet = total;
  if (destination === 'ORIGINAL' && payment && !tooOld) {
    const share = Math.round((total * walletPaid) / toCents(order.total));
    wallet = Math.min(share, walletCap, total);
    let card = total - wallet;
    if (card > cardCap) { card = cardCap; wallet = total - card; }
  }
  const cardPart = total - wallet;

  const vendorReverse = parts.reduce((n, p) => n + p.vendor, 0);
  const commissionReverse = parts.reduce((n, p) => n + p.commission, 0);
  const refund = await tx.refund.create({
    data: {
      reference: newRefundReference(), paymentId: cardPart > 0 ? payment!.id : null, orderId: order.id, vendorOrderId: parts.length === 1 ? parts[0]!.sub.id : r.vendorOrderId ?? null,
      amount: fromCents(total), walletAmount: fromCents(wallet), destination: wallet === total && cardPart === 0 ? (walletPaid === 0 || destination === 'WALLET' ? 'WALLET' : 'ORIGINAL') : 'ORIGINAL',
      reason: r.reason.slice(0, 500), goodsAmount: fromCents(parts.reduce((n, p) => n + p.goods, 0)), deliveryAmount: fromCents(parts.reduce((n, p) => n + p.delivery, 0)),
      vendorReverse: fromCents(vendorReverse), martifyReverse: fromCents(total - vendorReverse), commissionReverse: fromCents(commissionReverse),
      returnRequestId: r.returnRequestId ?? null, disputeId: r.disputeId ?? null, createdById: r.actor.id,
      items: { create: parts.flatMap((p) => p.items.map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity, goodsAmount: fromCents(i.goods), vendorAmount: fromCents(i.vendor), commissionAmount: fromCents(i.commission) }))) },
    },
  });

  // ───────── ledger: the vendor's and Martify's shares move to "in flight"
  const legs: Leg[] = [];
  for (const p of parts) {
    const t = p.goods + p.delivery;
    legs.push(...(await takeFrom(tx, W.vendor(p.sub.vendorId), 'vendor', p.sub.id, p.vendor, `Refund on ${p.sub.subOrderNumber}`)));
    legs.push(...(await takeFrom(tx, W.martify(), 'martify', p.sub.id, t - p.vendor, `Refund on ${p.sub.subOrderNumber}`)));
  }
  legs.push(credit(W.martify(), 'RESERVED', total, 'Refund on its way to the customer'));
  await post(tx, {
    reference: `REFUND:${refund.id}`, kind: 'REFUND', description: `Refund ${refund.reference} for order ${order.orderNumber}: ${r.reason.slice(0, 120)}`, sourceType: 'REFUND', sourceId: refund.id, orderId: order.id, actor: r.actor, legs,
  });

  // ───────── commission taken back on items that were already delivered
  for (const p of parts) {
    for (const i of p.items) {
      const sale = await tx.commissionEntry.findFirst({ where: { orderItemId: i.orderItemId, kind: 'SALE' } });
      if (!sale || i.commission <= 0) continue;
      await tx.commissionEntry.create({
        data: {
          kind: 'REVERSAL', orderId: order.id, vendorOrderId: p.sub.id, vendorId: p.sub.vendorId, orderItemId: i.orderItemId, refundId: refund.id, ruleId: sale.ruleId, ruleLabel: sale.ruleLabel, quantity: i.quantity,
          ratePct: sale.ratePct, baseAmount: fromCents(i.goods), commissionAmount: fromCents(i.commission),
          commissionVat: fromCents(toCents(sale.commissionVat) > 0 ? Math.round((i.commission * toCents(sale.commissionVat)) / Math.max(1, toCents(sale.commissionAmount))) : 0), salesVat: 0,
        },
      });
    }
  }
  return refund;
}

/** Sends a pending refund to PayFast (card part), credits the wallet part, and settles the ledger. Safe to call again for a FAILED refund. */
export async function processRefund(refundId: string) {
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId }, include: { payment: true, order: { include: { customer: { include: { user: true } } } } } });
  if (refund.status === 'COMPLETED') return refund;
  if (refund.status === 'FAILED') await prisma.refund.update({ where: { id: refund.id }, data: { status: 'PENDING', failureReason: null } });
  const cardCents = toCents(refund.amount) - toCents(refund.walletAmount);
  let providerReference: string | null = null;
  if (cardCents > 0) {
    if (!refund.payment) return prisma.refund.update({ where: { id: refund.id }, data: { status: 'FAILED', failureReason: 'No payment to refund to' } });
    const res = await requestRefund(refund.payment.providerPaymentId ?? refund.payment.reference, cardCents, refund.reason);
    if (!res.ok) return prisma.refund.update({ where: { id: refund.id }, data: { status: 'FAILED', failureReason: res.message ?? 'Refund failed' } });
    providerReference = res.providerReference ?? null;
  }
  let newlyDone = false;
  const done = await prisma.$transaction(async (tx) => {
    const flipped = await tx.refund.updateMany({ where: { id: refund.id, status: 'PENDING' }, data: { status: 'COMPLETED', providerReference, completedAt: new Date() } });
    if (flipped.count !== 1) return tx.refund.findUniqueOrThrow({ where: { id: refund.id } });
    newlyDone = true;
    const walletCents = toCents(refund.walletAmount);
    const legs: Leg[] = [debit(W.martify(), 'RESERVED', toCents(refund.amount), 'Refund paid out')];
    if (cardCents > 0) legs.push(moneyOut('PAYFAST', cardCents, 'Refund to the original payment'));
    if (walletCents > 0) legs.push(credit(W.customer(refund.order.customerId), 'AVAILABLE', walletCents, 'Refund credit'));
    await post(tx, {
      reference: `REFUND_DONE:${refund.id}`, kind: 'REFUND_PAID', description: `Refund ${refund.reference} paid${walletCents > 0 ? ` (${rand(fromCents(walletCents))} to the wallet)` : ''}`, sourceType: 'REFUND', sourceId: refund.id, orderId: refund.orderId, actor: SYSTEM, legs,
    });
    if (refund.payment && cardCents > 0) {
      const pay = await tx.payment.update({ where: { id: refund.payment.id }, data: { amountRefunded: { increment: fromCents(cardCents) } } });
      await tx.payment.update({ where: { id: pay.id }, data: { status: toCents(pay.amountRefunded) >= toCents(pay.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED' } });
    }
    if (refund.destination !== 'UNALLOCATED') {
      const all = await tx.refund.aggregate({ where: { orderId: refund.orderId, destination: { not: 'UNALLOCATED' }, status: 'COMPLETED' }, _sum: { amount: true } });
      const full = toCents(all._sum.amount ?? 0) >= toCents(refund.order.total);
      await tx.order.update({ where: { id: refund.orderId }, data: { paymentState: full ? 'REFUNDED' : 'PARTIALLY_REFUNDED' } });
    }
    if (refund.returnRequestId) await tx.returnRequest.update({ where: { id: refund.returnRequestId }, data: { refundStatus: 'REFUNDED' } });
    return tx.refund.findUniqueOrThrow({ where: { id: refund.id } });
  });
  if (newlyDone) {
    await audit(null, 'refund.paid', 'refund', refund.id, undefined, { reference: refund.reference, orderNumber: refund.order.orderNumber, amount: Number(refund.amount), toWallet: Number(refund.walletAmount), destination: refund.destination })
      .catch((err) => logger.error({ err }, 'refund audit entry failed'));
    const u = refund.order.customer.user;
    const toWallet = toCents(refund.walletAmount);
    const text = toWallet >= toCents(refund.amount) && refund.destination !== 'UNALLOCATED' ? 'to your Martify wallet' : toWallet > 0 ? `to your original payment method and ${rand(refund.walletAmount)} to your Martify wallet` : 'to your original payment method';
    await notify('refund.processed', { userId: u.id, email: refund.order.email }, { firstName: u.firstName, orderNumber: refund.order.orderNumber, amount: rand(refund.amount), destination: text }, `/account/orders/${refund.order.orderNumber}`)
      .catch((err) => logger.error({ err }, 'refund notification failed'));
  }
  return done;
}

export type { Prisma };
