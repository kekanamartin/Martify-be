import type { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { getSettings } from '../../services/settings';
import { SYSTEM } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';
import { W, credit, debit, moneyIn, moneyOut, post, type Leg } from './ledger';
import { postOrderPaid, postRetailPointFee, releaseParcel, postUnallocatedPayment } from './postings';
import { createCommissionEntries } from './commissions';

/**
 * Corrects ledger postings whose source is the order id although the order has a real Payment row (the first demo seed did this).
 * Only the source id (and the fee reference that contains it) changes, inside one transaction that switches on the database's
 * narrow repair exception. Amounts and lines are never touched. Safe to run again; returns how many postings were corrected.
 */
export async function repairPaymentSources(prisma: PrismaClient = defaultPrisma) {
  const posts = await prisma.ledgerPosting.findMany({ where: { kind: { in: ['ORDER_PAID', 'PROVIDER_FEE'] }, sourceId: { not: null }, orderId: { not: null } }, select: { id: true, kind: true, reference: true, sourceId: true, orderId: true } });
  let fixed = 0;
  for (const p of posts) {
    if (p.sourceId !== p.orderId) continue;
    const pay = await prisma.payment.findFirst({ where: { orderId: p.orderId!, verifiedAt: { not: null }, status: { in: ['COMPLETE', 'PARTIALLY_REFUNDED', 'REFUNDED'] } }, orderBy: { verifiedAt: 'asc' } });
    if (!pay) continue;
    const reference = p.kind === 'PROVIDER_FEE' ? `PROVIDER_FEE:${pay.id}` : p.reference;
    if (reference !== p.reference && (await prisma.ledgerPosting.findUnique({ where: { reference } }))) continue;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('martify.ledger_source_repair', 'on', true)`;
      await tx.ledgerPosting.update({ where: { id: p.id }, data: { sourceId: pay.id, reference } });
    });
    fixed += 1;
  }
  if (fixed) logger.info({ fixed }, 'ledger posting sources corrected to the payment id');
  return fixed;
}

/**
 * Gives orders that were paid before Module 4A their ledger entries, so the books cover every order.
 * Safe to run again: every posting has a fixed reference. Refunds from before Module 4A had no vendor
 * share recorded, so the vendor's share is taken in the parcel's own ratio.
 */
export async function backfillLedger(prisma: PrismaClient = defaultPrisma) {
  const orders = await prisma.order.findMany({ where: { paymentState: { in: ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'] } }, include: { payments: { orderBy: { verifiedAt: 'asc' } }, subOrders: true }, orderBy: { createdAt: 'asc' } });
  let posted = 0;
  for (const o of orders) {
    if (await prisma.ledgerPosting.findUnique({ where: { reference: `ORDER_PAID:${o.id}` } })) continue;
    const primary = o.payments.find((p) => p.verifiedAt && ['COMPLETE', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(p.status)) ?? null;
    if (!primary && toCents(o.walletAmount) === 0) continue;
    await prisma.$transaction(async (tx) => {
      // A paid order needs a payment in the same amount; older orders in the demo data may differ by delivery rounding, so use the order total.
      await postOrderPaid(tx, o.id, primary?.id ?? null, primary?.feeAmount ? Math.abs(toCents(primary.feeAmount)) : null, SYSTEM);
      // A second payment for the same order was refunded as a duplicate.
      for (const extra of o.payments.filter((p) => p.id !== primary?.id && p.verifiedAt && ['COMPLETE', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(p.status))) {
        await postUnallocatedPayment(tx, o.id, extra.id, toCents(extra.amount), o.orderNumber);
      }
    });
    posted += 1;
  }
  // Refunds from before Module 4A.
  const refunds = await prisma.refund.findMany({ where: { status: { in: ['PENDING', 'COMPLETED'] } }, include: { order: { include: { subOrders: true, payments: { orderBy: { verifiedAt: 'asc' } } } } }, orderBy: { createdAt: 'asc' } });
  for (const r of refunds) {
    if (await prisma.ledgerPosting.findUnique({ where: { reference: `REFUND:${r.id}` } })) continue;
    if (await prisma.ledgerPosting.findUnique({ where: { reference: `REFUND_DONE:${r.id}` } })) continue;
    const cents = toCents(r.amount);
    const primary = r.order.payments.find((p) => p.verifiedAt && ['COMPLETE', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(p.status));
    const unallocated = r.destination === 'UNALLOCATED' || (r.paymentId && primary && r.paymentId !== primary.id);
    await prisma.$transaction(async (tx) => {
      if (unallocated) {
        if (r.destination !== 'UNALLOCATED') await tx.refund.update({ where: { id: r.id }, data: { destination: 'UNALLOCATED' } });
        await postUnallocatedPayment(tx, r.orderId, r.paymentId ?? r.id, toCents((await tx.payment.findFirst({ where: { id: r.paymentId ?? undefined } }))?.amount ?? r.amount), r.order.orderNumber);
        if (r.status === 'COMPLETED') await post(tx, { reference: `REFUND_DONE:${r.id}`, kind: 'REFUND_PAID', description: `Refund ${r.reference} paid`, sourceType: 'REFUND', sourceId: r.id, orderId: r.orderId, actor: SYSTEM, legs: [debit(W.martify(), 'RESERVED', cents), moneyOut('PAYFAST', cents)] });
        return;
      }
      const sub = r.vendorOrderId ? r.order.subOrders.find((s) => s.id === r.vendorOrderId) : null;
      const legs: Leg[] = [];
      let vendor = 0;
      if (sub) {
        vendor = Math.round((cents * toCents(sub.vendorAmount)) / Math.max(1, toCents(sub.total)));
        legs.push(debit(W.vendor(sub.vendorId), 'PENDING', vendor, 'Refund (earlier order)', sub.id), debit(W.martify(), 'PENDING', cents - vendor, 'Refund (earlier order)', sub.id));
      } else legs.push(debit(W.martify(), 'PENDING', cents, 'Refund (earlier order)'));
      legs.push(credit(W.martify(), 'RESERVED', cents));
      await post(tx, { reference: `REFUND:${r.id}`, kind: 'REFUND', description: `Refund ${r.reference} (earlier order)`, sourceType: 'REFUND', sourceId: r.id, orderId: r.orderId, actor: SYSTEM, legs });
      await tx.refund.update({ where: { id: r.id }, data: { vendorReverse: fromCents(vendor), martifyReverse: fromCents(cents - vendor), goodsAmount: r.amount } });
      if (r.status === 'COMPLETED') await post(tx, { reference: `REFUND_DONE:${r.id}`, kind: 'REFUND_PAID', description: `Refund ${r.reference} paid`, sourceType: 'REFUND', sourceId: r.id, orderId: r.orderId, actor: SYSTEM, legs: [debit(W.martify(), 'RESERVED', cents), moneyOut('PAYFAST', cents)] });
    });
  }
  // Retail Point fees, commission and released money for parcels delivered before Module 4A.
  const fees = await prisma.retailPointFee.findMany();
  for (const f of fees) await prisma.$transaction((tx) => postRetailPointFee(tx, f));
  const delivered = await prisma.vendorOrder.findMany({ where: { status: { in: ['DELIVERED', 'COLLECTED_BY_CUSTOMER'] }, order: { paymentState: { in: ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'] } } }, select: { id: true, deliveredAt: true } });
  const days = Number((await getSettings(['payout.clearance_days']))['payout.clearance_days'] ?? 7);
  for (const p of delivered) {
    await createCommissionEntries(p.id);
    if (p.deliveredAt && p.deliveredAt.getTime() <= Date.now() - days * 86_400_000) await prisma.$transaction((tx) => releaseParcel(tx, p.id));
  }
  if (posted) logger.info({ posted }, 'ledger backfilled for earlier orders');
  void moneyIn;
  return { ordersPosted: posted };
}
