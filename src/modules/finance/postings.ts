import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { getSettings } from '../../services/settings';
import { SYSTEM, type Actor, type Tx } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';
import { rand } from '../commerce/common';
import { W, bucketForParcel, credit, debit, moneyIn, moneyOut, post, type Leg } from './ledger';

/**
 * Money postings for the events in an order's life. Each one has a fixed reference, so it can be
 * called again for the same event (a repeated PayFast notification, a job that runs twice) without
 * posting twice.
 */

const signed = (side: 'martify', cents: number, bucket: 'PENDING' | 'AVAILABLE', memo: string, vendorOrderId?: string | null): Leg[] =>
  cents === 0 ? [] : [cents > 0 ? credit(W.martify(), bucket, cents, memo, vendorOrderId) : debit(W.martify(), bucket, -cents, memo, vendorOrderId)];
void signed;

// ───────────────────────────── wallet credit at checkout

/** Holds wallet credit for an order that has just been placed (available → reserved). */
export async function reserveWalletForOrder(tx: Tx, o: { id: string; orderNumber: string; customerId: string }, cents: number, actor: Actor) {
  if (cents <= 0) return;
  const seq = await tx.ledgerPosting.count({ where: { sourceId: o.id, kind: 'WALLET_RESERVE' } });
  await post(tx, {
    reference: `WALLET_RESERVE:${o.id}:${seq + 1}`, kind: 'WALLET_RESERVE', description: `Wallet credit held for order ${o.orderNumber}`, sourceType: 'WALLET', sourceId: o.id, orderId: o.id, actor,
    legs: [debit(W.customer(o.customerId), 'AVAILABLE', cents), credit(W.customer(o.customerId), 'RESERVED', cents)],
  });
  await tx.order.update({ where: { id: o.id }, data: { walletAmount: fromCents(cents) } });
}

/** Gives the held wallet credit back (payment failed, order cancelled or the hold ran out). Does nothing once the order is paid. */
export async function releaseWalletReservation(tx: Tx, orderId: string, why: string, actor: Actor = SYSTEM) {
  const o = await tx.order.findUnique({ where: { id: orderId } });
  if (!o || toCents(o.walletAmount) <= 0) return 0;
  if (o.paymentState === 'PAID' || o.paymentState === 'PARTIALLY_REFUNDED' || o.paymentState === 'REFUNDED') return 0;
  const cents = toCents(o.walletAmount);
  const seq = await tx.ledgerPosting.count({ where: { sourceId: o.id, kind: 'WALLET_RELEASE' } });
  await post(tx, {
    reference: `WALLET_RELEASE:${o.id}:${seq + 1}`, kind: 'WALLET_RELEASE', description: `Wallet credit given back (${why}) for order ${o.orderNumber}`, sourceType: 'WALLET', sourceId: o.id, orderId: o.id, actor,
    legs: [debit(W.customer(o.customerId), 'RESERVED', cents), credit(W.customer(o.customerId), 'AVAILABLE', cents)],
  });
  await tx.order.update({ where: { id: o.id }, data: { walletAmount: 0 } });
  return cents;
}

// ───────────────────────────── payment confirmed

/** The order is paid: money comes in, and each vendor's share and Martify's share are set aside as pending. */
export async function postOrderPaid(tx: Tx, orderId: string, paymentId: string | null, feeCents: number | null, actor: Actor) {
  const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { subOrders: { orderBy: { subOrderNumber: 'asc' } } } });
  const total = toCents(o.total);
  const wallet = toCents(o.walletAmount);
  const legs: Leg[] = [];
  if (wallet > 0) legs.push(debit(W.customer(o.customerId), 'RESERVED', wallet, 'Paid with wallet credit'));
  if (total - wallet > 0) legs.push(moneyIn('PAYFAST', total - wallet, 'Paid through PayFast'));
  let martifyLeft = total;
  o.subOrders.forEach((s, i) => {
    const vendor = Math.min(Math.max(0, toCents(s.vendorAmount)), total);
    const last = i === o.subOrders.length - 1;
    // The last parcel takes whatever is left, so the lines always add up to the order total to the cent.
    const martify = last ? martifyLeft - vendor - 0 : toCents(s.total) - vendor;
    martifyLeft -= toCents(s.total);
    legs.push(credit(W.vendor(s.vendorId), 'PENDING', vendor, `Your share of ${s.subOrderNumber}`, s.id));
    if (martify > 0) legs.push(credit(W.martify(), 'PENDING', martify, `Commission and delivery on ${s.subOrderNumber}`, s.id));
    else if (martify < 0) legs.push(debit(W.martify(), 'PENDING', -martify, `Martify-funded discount on ${s.subOrderNumber}`, s.id));
  });
  // Fix the last parcel: credits to vendors and Martify must equal the money that came in.
  const res = await post(tx, {
    reference: `ORDER_PAID:${o.id}`, kind: 'ORDER_PAID', description: `Payment received for order ${o.orderNumber}`, sourceType: 'PAYMENT', sourceId: paymentId ?? o.id, orderId: o.id, actor, legs: rebalance(legs, total),
  });
  if (!res.duplicate && feeCents && feeCents > 0) await postProviderFee(tx, o.id, o.orderNumber, paymentId ?? o.id, feeCents);
  return res;
}

/** Makes the credits equal the money in by adjusting the last Martify line (guards against a one-cent rounding gap). */
function rebalance(legs: Leg[], total: number): Leg[] {
  const ins = legs.filter((l) => l.direction === 'DEBIT').reduce((n, l) => n + l.cents, 0);
  const outs = legs.filter((l) => l.direction === 'CREDIT').reduce((n, l) => n + l.cents, 0);
  if (ins === outs) return legs;
  const gap = ins - outs;
  const idx = [...legs].map((l, i) => ({ l, i })).reverse().find((x) => x.l.wallet?.type === 'MARTIFY' && x.l.bucket === 'PENDING');
  logger.warn({ gap, total }, 'order payment lines were off by cents; adjusted on the Martify line');
  const adjusted = [...legs];
  if (idx) {
    const cur = idx.l.direction === 'CREDIT' ? idx.l.cents : -idx.l.cents;
    const next = cur + gap;
    adjusted[idx.i] = next >= 0 ? { ...idx.l, direction: 'CREDIT', cents: next } : { ...idx.l, direction: 'DEBIT', cents: -next };
  } else adjusted.push(gap > 0 ? credit(W.martify(), 'PENDING', gap) : debit(W.martify(), 'PENDING', -gap));
  return adjusted;
}

/** PayFast's fee is paid by Martify. */
export async function postProviderFee(tx: Tx, orderId: string | null, label: string, sourceId: string, feeCents: number) {
  await post(tx, {
    reference: `PROVIDER_FEE:${sourceId}`, kind: 'PROVIDER_FEE', description: `PayFast fee on ${label}`, sourceType: 'FEE', sourceId, orderId, actor: SYSTEM,
    legs: [debit(W.martify(), 'AVAILABLE', feeCents, 'PayFast fee (paid by Martify)'), moneyOut('PAYFAST', feeCents, 'PayFast fee')],
  });
}

/** A payment arrived that cannot become an order (a duplicate or one that came too late): hold it until it is refunded. */
export async function postUnallocatedPayment(tx: Tx, orderId: string, paymentId: string, cents: number, label: string) {
  await post(tx, {
    reference: `UNALLOCATED:${paymentId}`, kind: 'UNALLOCATED_PAYMENT', description: `Payment received but not used for order ${label}; held until it is refunded`, sourceType: 'PAYMENT', sourceId: paymentId, orderId, actor: SYSTEM,
    legs: [moneyIn('PAYFAST', cents), credit(W.martify(), 'RESERVED', cents)],
  });
}

// ───────────────────────────── funds become available

/** Seven days (Settings) after delivery, a parcel's pending money becomes available. Safe to run again. */
export async function releaseDueFunds(now = new Date()) {
  const s = await getSettings(['payout.clearance_days']);
  const days = Number(s['payout.clearance_days'] ?? 7);
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const parcels = await prisma.vendorOrder.findMany({ where: { status: { in: ['DELIVERED', 'COLLECTED_BY_CUSTOMER'] }, deliveredAt: { lte: cutoff } }, select: { id: true } });
  let released = 0;
  for (const p of parcels) {
    const done = await prisma.$transaction((tx) => releaseParcel(tx, p.id)).catch((err) => { logger.error({ err, parcel: p.id }, 'could not release pending funds'); return false; });
    if (done) released += 1;
  }
  return { released };
}

export async function releaseParcel(tx: Tx, vendorOrderId: string) {
  const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId } });
  const v = await bucketForParcel(tx, W.vendor(sub.vendorId), 'PENDING', sub.id);
  const m = await bucketForParcel(tx, W.martify(), 'PENDING', sub.id);
  const legs: Leg[] = [];
  if (v > 0) legs.push(debit(W.vendor(sub.vendorId), 'PENDING', v, `Released: ${sub.subOrderNumber}`, sub.id), credit(W.vendor(sub.vendorId), 'AVAILABLE', v, `Released: ${sub.subOrderNumber}`, sub.id));
  else if (v < 0) legs.push(credit(W.vendor(sub.vendorId), 'PENDING', -v, undefined, sub.id), debit(W.vendor(sub.vendorId), 'AVAILABLE', -v, undefined, sub.id));
  if (m > 0) legs.push(debit(W.martify(), 'PENDING', m, `Released: ${sub.subOrderNumber}`, sub.id), credit(W.martify(), 'AVAILABLE', m, `Released: ${sub.subOrderNumber}`, sub.id));
  else if (m < 0) legs.push(credit(W.martify(), 'PENDING', -m, undefined, sub.id), debit(W.martify(), 'AVAILABLE', -m, undefined, sub.id));
  if (!legs.length) return false;
  const r = await post(tx, { reference: `RELEASE:${sub.id}`, kind: 'RELEASE', description: `Money for parcel ${sub.subOrderNumber} is now available`, sourceType: 'RELEASE', sourceId: sub.id, orderId: sub.orderId, actor: SYSTEM, legs });
  return !r.duplicate;
}

// ───────────────────────────── Retail Point and courier earnings

export async function postRetailPointFee(tx: Tx, fee: { id: string; retailPointId: string; type: 'COLLECTION' | 'RETURN'; amount: unknown; vendorOrderId: string | null }) {
  const cents = toCents(fee.amount);
  if (cents <= 0) return;
  const sub = fee.vendorOrderId ? await tx.vendorOrder.findUnique({ where: { id: fee.vendorOrderId }, select: { trackingNumber: true } }) : null;
  const what = fee.type === 'COLLECTION' ? 'Collection' : 'Return';
  await post(tx, {
    reference: `RP_FEE:${fee.id}`, kind: 'RETAIL_POINT_FEE', description: `${what} fee${sub ? ` for parcel ${sub.trackingNumber}` : ''}`, sourceType: 'FEE', sourceId: fee.id, actor: SYSTEM,
    legs: [debit(W.martify(), 'AVAILABLE', cents, `Paid to Retail Point (${rand(fromCents(cents))})`, fee.vendorOrderId), credit(W.retailPoint(fee.retailPointId), 'AVAILABLE', cents, undefined, fee.vendorOrderId)],
  });
}

/** Takes back a share of the collection fee when goods are returned and refunded (the share follows the value refunded). */
export async function reverseRetailPointFee(tx: Tx, vendorOrderId: string, shareNum: number, shareDen: number, refundId: string) {
  if (shareDen <= 0 || shareNum <= 0) return 0;
  const fee = await tx.retailPointFee.findFirst({ where: { vendorOrderId, type: 'COLLECTION' } });
  if (!fee) return 0;
  const feeCents = toCents(fee.amount);
  const left = feeCents - toCents(fee.reversedAmount);
  let cents = Math.min(left, Math.round((feeCents * shareNum) / shareDen));
  if (cents <= 0) return 0;
  const rp = await tx.wallet.findUnique({ where: { ownerKey: `RETAIL_POINT:${fee.retailPointId}` } });
  cents = Math.min(cents, rp ? toCents(rp.available) : 0);
  if (cents <= 0) return 0;
  const r = await post(tx, {
    reference: `RP_FEE_BACK:${refundId}`, kind: 'RETAIL_POINT_FEE_BACK', description: 'Part of the collection fee taken back because the goods were returned', sourceType: 'REFUND', sourceId: refundId, actor: SYSTEM,
    legs: [debit(W.retailPoint(fee.retailPointId), 'AVAILABLE', cents, undefined, vendorOrderId), credit(W.martify(), 'AVAILABLE', cents, undefined, vendorOrderId)],
  });
  if (!r.duplicate) await tx.retailPointFee.update({ where: { id: fee.id }, data: { reversedAmount: { increment: fromCents(cents) } } });
  return cents;
}

/** Martify pays the delivery partner for a home delivery (the amount is a Setting; 0 means the courier is paid outside the platform). */
export async function postCourierCost(shipmentId: string) {
  const sh = await prisma.shipment.findUnique({ where: { id: shipmentId }, include: { vendorOrder: { select: { id: true, orderId: true, trackingNumber: true } } } });
  if (!sh || sh.kind !== 'HOME_DELIVERY' || !sh.driverId) return false;
  const s = await getSettings(['delivery.courier_cost']);
  const cents = toCents(s['delivery.courier_cost'] ?? 0);
  if (cents <= 0) return false;
  return prisma.$transaction(async (tx) => {
    const r = await post(tx, {
      reference: `COURIER:${sh.id}`, kind: 'COURIER_COST', description: `Delivery of parcel ${sh.vendorOrder.trackingNumber}`, sourceType: 'FEE', sourceId: sh.id, orderId: sh.vendorOrder.orderId, actor: SYSTEM,
      legs: [debit(W.martify(), 'AVAILABLE', cents, 'Courier cost', sh.vendorOrder.id), credit(W.driver(sh.driverId!), 'AVAILABLE', cents, undefined, sh.vendorOrder.id)],
    });
    return !r.duplicate;
  });
}

export type { Prisma };
