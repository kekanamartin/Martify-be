import type { ReturnKind, Shipment, VendorOrder } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { notify } from '../../services/notifications';
import { getSettings } from '../../services/settings';
import type { Actor, Tx } from '../commerce/common';
import { advance, notifyParcel, type After } from './parcel';
import { nextReference } from './references';
import { createShipment, sendToProvider } from './shipments';

type Sub = Pick<VendorOrder, 'id' | 'orderId' | 'status' | 'warehouseId' | 'trackingNumber' | 'deliveryAttempts'>;

/**
 * A parcel that never reached the customer is coming back: an uncollected Retail Point parcel, or a
 * home delivery that failed too often. A return record and a "return to sender" task are created.
 * The warehouse checks the goods in later; nothing is refunded here (Module 4).
 */
export async function openSenderReturn(tx: Tx, sub: Sub, kind: Extract<ReturnKind, 'UNCOLLECTED' | 'FAILED_DELIVERY'>, from: { label: string; retailPointId?: string | null }, after: After, actor: Actor) {
  const items = await tx.orderItem.findMany({ where: { vendorOrderId: sub.id } });
  const ret = await tx.returnRequest.create({
    data: {
      reference: await nextReference(tx, 'RET'), orderId: sub.orderId, vendorOrderId: sub.id, kind, status: 'IN_TRANSIT', warehouseId: sub.warehouseId,
      details: kind === 'UNCOLLECTED' ? 'Not collected within the holding time.' : 'Delivery failed too many times.', inTransitAt: new Date(),
      items: { create: items.filter((i) => i.quantity - i.cancelledQty > 0).map((i) => ({ orderItemId: i.id, quantity: i.quantity - i.cancelledQty })) },
    },
  });
  const wh = sub.warehouseId ? await tx.warehouse.findUnique({ where: { id: sub.warehouseId } }) : null;
  const shipment = await createShipment(tx, {
    vendorOrderId: sub.id, kind: 'RETURN_TO_SENDER', fromLabel: from.label, toLabel: wh?.name ?? 'Vendor', fromRetailPointId: from.retailPointId ?? null,
    toWarehouseId: sub.warehouseId, returnRequestId: ret.id,
  });
  after.push(async () => { await sendToProvider(shipment.id); });
  void actor;
  return { ret, shipment };
}

/**
 * The driver could not deliver. The parcel goes to "Delivery failed"; if attempts are left a new
 * delivery task is created, otherwise the parcel is returned to sender. The customer is told either way.
 */
export async function failDelivery(tx: Tx, sub: Sub, failed: Shipment | null, reason: string, actor: Actor, after: After) {
  const s = await getSettings(['delivery.max_attempts']);
  const max = Math.max(1, Number(s['delivery.max_attempts'] ?? 2));
  const attempts = sub.deliveryAttempts + 1;
  await tx.vendorOrder.update({ where: { id: sub.id }, data: { deliveryAttempts: attempts } });
  const failedSub = await advance(tx, sub, 'DELIVERY_FAILED', actor, { type: 'DELIVERY_FAILED', message: 'The delivery attempt failed.', shipmentId: failed?.id, source: actor.role === 'DRIVER' ? 'DRIVER' : 'SHIPDAY', internal: { reason, attempt: attempts } }, reason);
  let nextStep: string;
  if (attempts < max) {
    const fromWarehouseId = failed?.fromWarehouseId ?? sub.warehouseId;
    const again = await createShipment(tx, { vendorOrderId: sub.id, kind: 'HOME_DELIVERY', fromLabel: failed?.fromLabel ?? 'Martify', toLabel: 'Customer address', fromWarehouseId, fromDcId: failed?.fromDcId, attempt: attempts + 1 });
    await tx.shipmentEvent.create({ data: { vendorOrderId: sub.id, shipmentId: again.id, type: 'REATTEMPT_SCHEDULED', message: 'We will try to deliver again.', source: 'SYSTEM' } });
    after.push(async () => { await sendToProvider(again.id); });
    nextStep = 'We will try to deliver again.';
  } else {
    await advance(tx, failedSub, 'RETURNED_TO_SENDER', actor, { type: 'RETURNING_TO_SENDER', message: 'The parcel is being returned to Martify.', source: 'SYSTEM' }, `Delivery failed ${attempts} times`);
    await openSenderReturn(tx, failedSub as Sub, 'FAILED_DELIVERY', { label: 'Customer address' }, after, actor);
    nextStep = 'The parcel is on its way back to Martify. We will contact you about your order.';
  }
  const order = await tx.order.findUniqueOrThrow({ where: { id: sub.orderId }, include: { customer: { include: { user: true } } } });
  after.push(async () => {
    const u = order.customer.user;
    await notify('delivery.failed', { userId: u.id, email: order.email, mobile: order.phone ?? u.mobile }, { firstName: u.firstName, orderNumber: order.orderNumber, trackingNumber: sub.trackingNumber, reason, nextStep }, `/account/orders/${order.orderNumber}`);
  });
  void env;
  return nextStep;
}

export { notifyParcel, prisma };
