import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { notify } from '../../services/notifications';
import { getSettings } from '../../services/settings';
import { logisticsEvents, type ParcelDeliveredEvent, type ReturnReceivedEvent } from '../logistics/hooks';
import { SYSTEM, rand } from '../commerce/common';
import { toCents } from '../commerce/pricing';
import { createCommissionEntries } from './commissions';
import { createRefund, processRefund } from './refunds';
import { postCourierCost, releaseParcel, reverseRetailPointFee } from './postings';

/**
 * Goods came back and were checked in: the customer is refunded for the units that arrived.
 * The vendor is told, the vendor's commission and the Retail Point fee are taken back in proportion.
 * Safe to call again: a return can only have one refund.
 */
export async function handleReturnReceived(ev: ReturnReceivedEvent) {
  const existing = await prisma.refund.findUnique({ where: { returnRequestId: ev.returnId } });
  if (existing) return existing;
  const ret = await prisma.returnRequest.findUniqueOrThrow({ where: { id: ev.returnId } });
  const s = await getSettings(['returns.refund_delivery_on_change_of_mind']);
  const includeDelivery = ev.kind === 'FAILED_DELIVERY' ? true : ev.kind === 'UNCOLLECTED' ? false : ret.window === 'CHANGE_OF_MIND' ? s['returns.refund_delivery_on_change_of_mind'] === true : true;
  const reason = ev.kind === 'CUSTOMER' ? `Return ${ev.reference}` : ev.kind === 'UNCOLLECTED' ? `Parcel not collected (${ev.reference})` : `Delivery failed (${ev.reference})`;
  let refundId: string | null = null;
  try {
    const refund = await prisma.$transaction(async (tx) => {
      const r = await createRefund(tx, { orderId: ev.orderId, vendorOrderId: ev.vendorOrderId, items: ev.items.map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity })), includeDelivery, reason, actor: SYSTEM, returnRequestId: ev.returnId });
      await tx.returnRequest.update({ where: { id: ev.returnId }, data: { refundStatus: 'REFUND_PENDING' } });
      const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: ev.vendorOrderId } });
      await reverseRetailPointFee(tx, sub.id, toCents(r.goodsAmount), Math.max(1, toCents(sub.total) - toCents(sub.deliveryFee)), r.id);
      return r;
    });
    refundId = refund.id;
  } catch (err) {
    logger.error({ err, returnId: ev.returnId }, 'could not create the refund for a return');
    await prisma.returnRequest.update({ where: { id: ev.returnId }, data: { refundStatus: 'REFUND_PENDING' } });
    throw err;
  }
  const done = await processRefund(refundId).catch((err) => { logger.error({ err, refundId }, 'refund processing failed'); return null; });
  const refund = done ?? (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } }));
  const sub = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: ev.vendorOrderId }, include: { vendor: true } });
  await notify('vendor.refund_issued', { userId: sub.vendor.ownerUserId, email: sub.vendor.email }, {
    vendorName: sub.vendor.businessName, subOrderNumber: sub.subOrderNumber, amount: rand(refund.amount), reason, vendorShare: rand(refund.vendorReverse), vendorLink: `${env.APP_URL}/vendor/refunds`,
  }, `/vendor/refunds`).catch((err) => logger.error({ err }, 'vendor refund notice failed'));
  return refund;
}

/** A parcel reached the customer: commission is recorded for the delivered items and the courier is paid. */
export async function handleParcelDelivered(ev: ParcelDeliveredEvent) {
  await createCommissionEntries(ev.vendorOrderId);
  const shipments = await prisma.shipment.findMany({ where: { vendorOrderId: ev.vendorOrderId, kind: 'HOME_DELIVERY' }, select: { id: true } });
  for (const sh of shipments) await postCourierCost(sh.id);
  // A parcel delivered a week ago or more (a late scan) is released straight away.
  const s = await getSettings(['payout.clearance_days']);
  if (ev.deliveredAt.getTime() <= Date.now() - Number(s['payout.clearance_days'] ?? 7) * 86_400_000) await prisma.$transaction((tx) => releaseParcel(tx, ev.vendorOrderId));
}

let registered = false;
export function registerFinanceEvents() {
  if (registered) return;
  registered = true;
  logisticsEvents.on('parcel.delivered', (ev) => { handleParcelDelivered(ev).catch((err) => logger.error({ err, parcel: ev.vendorOrderId }, 'finance: delivery hook failed')); });
}
registerFinanceEvents();

/** Safety net for the hourly job: delivered parcels whose delivery event was missed still get their commission entries. */
export async function catchUpCommissions() {
  const parcels = await prisma.vendorOrder.findMany({ where: { status: { in: ['DELIVERED', 'COLLECTED_BY_CUSTOMER'] }, order: { paymentState: { in: ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'] } }, items: { some: { commissionEntries: { none: { kind: 'SALE' } } } } }, select: { id: true }, take: 200 });
  for (const p of parcels) await createCommissionEntries(p.id).catch((err) => logger.error({ err, parcel: p.id }, 'commission catch-up failed'));
  return parcels.length;
}
