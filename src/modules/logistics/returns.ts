import type { Prisma, ReturnRequest } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { notify } from '../../services/notifications';
import { getSettings } from '../../services/settings';
import { formatSaDateTime } from '../../lib/datetime';
import type { Actor, Tx } from '../commerce/common';
import { advance, runAfter, type After } from './parcel';
import { moveStock } from './ledger';
import { logisticsEvents } from './hooks';
import { nextReference } from './references';
import { createShipment, sendToProvider } from './shipments';
import { recordRetailPointFee } from './retailpoint';
import { handleReturnReceived } from '../finance/events';

/** Customer returns (Module 3 handles the goods coming back; refunds are Module 4 — see hooks.ts and refund_status). */

export const returnInclude = {
  items: { include: { orderItem: { select: { id: true, name: true, sku: true, imageUrl: true, variantId: true, variantOptions: true, productId: true, quantity: true, cancelledQty: true } } } },
  vendorOrder: { select: { id: true, subOrderNumber: true, trackingNumber: true, status: true, fulfilment: true, warehouseId: true } },
  order: { select: { orderNumber: true } },
  refund: { select: { id: true, reference: true, amount: true, walletAmount: true, status: true, goodsAmount: true, deliveryAmount: true, completedAt: true, createdAt: true, failureReason: true } },
} satisfies Prisma.ReturnRequestInclude;
export type ReturnFull = Prisma.ReturnRequestGetPayload<{ include: typeof returnInclude }>;

export const returnView = (x: ReturnFull) => ({
  id: x.id, reference: x.reference, kind: x.kind, status: x.status, reason: x.reason, window: x.window, details: x.details, method: x.method,
  orderNumber: x.order.orderNumber, subOrderNumber: x.vendorOrder.subOrderNumber, trackingNumber: x.vendorOrder.trackingNumber, parcelStatus: x.vendorOrder.status,
  dropOffRetailPointId: x.dropOffRetailPointId, warehouseId: x.warehouseId, decisionNote: x.decisionNote, refundStatus: x.refundStatus,
  refund: x.refund ? { id: x.refund.id, reference: x.refund.reference, amount: Number(x.refund.amount), toWallet: Number(x.refund.walletAmount), toOriginal: Number(x.refund.amount) - Number(x.refund.walletAmount), goods: Number(x.refund.goodsAmount), delivery: Number(x.refund.deliveryAmount), status: x.refund.status, failureReason: x.refund.failureReason, at: (x.refund.completedAt ?? x.refund.createdAt).toISOString() } : null,
  requestedAt: x.requestedAt.toISOString(), decidedAt: x.decidedAt?.toISOString() ?? null, inTransitAt: x.inTransitAt?.toISOString() ?? null, receivedAt: x.receivedAt?.toISOString() ?? null,
  items: x.items.map((i) => ({ id: i.id, orderItemId: i.orderItemId, name: i.orderItem.name, sku: i.orderItem.sku, image: i.orderItem.imageUrl, quantity: i.quantity, received: i.receivedQty, outcome: i.outcome, outcomeNote: i.outcomeNote })),
});

const addMonths = (d: Date, m: number) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + m); return x; };

/** When the customer got the parcel (delivery or collection), from the parcel or its status history. */
export async function deliveredAt(sub: { id: string; deliveredAt: Date | null }) {
  if (sub.deliveredAt) return sub.deliveredAt;
  const h = await prisma.orderStatusHistory.findFirst({ where: { vendorOrderId: sub.id, toStatus: { in: ['DELIVERED', 'COLLECTED_BY_CUSTOMER'] } }, orderBy: { createdAt: 'asc' } });
  return h?.createdAt ?? null;
}

export async function returnWindows(delivered: Date) {
  const s = await getSettings(['returns.change_of_mind_days', 'returns.faulty_months']);
  const days = Number(s['returns.change_of_mind_days'] ?? 7);
  const months = Number(s['returns.faulty_months'] ?? 6);
  return { changeOfMindUntil: new Date(delivered.getTime() + days * 86_400_000), faultyUntil: addMonths(delivered, months), days, months };
}

/** Units of each order item that can still be returned (not cancelled, not already in another return). */
export async function returnableQuantities(vendorOrderId: string) {
  const items = await prisma.orderItem.findMany({ where: { vendorOrderId }, include: { product: { select: { returnEligible: true } } } });
  const used = await prisma.returnItem.groupBy({ by: ['orderItemId'], where: { returnRequest: { vendorOrderId, status: { notIn: ['REJECTED', 'CANCELLED'] } } }, _sum: { quantity: true } });
  return items.map((i) => ({ item: i, left: Math.max(0, i.quantity - i.cancelledQty - (used.find((u) => u.orderItemId === i.id)?._sum.quantity ?? 0)), changeOfMindAllowed: i.product.returnEligible }));
}

const REASON_WINDOW = { CHANGE_OF_MIND: 'CHANGE_OF_MIND', FAULTY: 'FAULTY', WRONG_ITEM: 'FAULTY', DAMAGED_ON_ARRIVAL: 'FAULTY', OTHER: 'FAULTY' } as const;

export interface CreateReturn {
  customerUserId: string;
  customerId: string;
  subOrderNumber: string;
  reason: keyof typeof REASON_WINDOW;
  details?: string;
  method: 'PICKUP' | 'RETAIL_POINT_DROP_OFF';
  retailPointId?: string;
  items: { orderItemId: string; quantity: number }[];
}

/** Customer return request: checked against the return windows in Settings. The parcel moves to "Return requested". */
export async function createReturn(c: CreateReturn, actor: Actor) {
  const sub = await prisma.vendorOrder.findFirst({ where: { subOrderNumber: c.subOrderNumber.toUpperCase(), order: { customerId: c.customerId } }, include: { order: true } });
  if (!sub) throw notFound('Parcel');
  if (!['DELIVERED', 'COLLECTED_BY_CUSTOMER'].includes(sub.status)) throw conflict('Only a parcel that was delivered or collected can be returned.');
  if (await prisma.returnRequest.findFirst({ where: { vendorOrderId: sub.id, status: { in: ['REQUESTED', 'APPROVED', 'IN_TRANSIT'] } } })) throw conflict('There is already an open return for this parcel.');
  const delivered = await deliveredAt(sub);
  if (!delivered) throw conflict('We cannot tell when this parcel was delivered. Please contact support.');
  const w = await returnWindows(delivered);
  const now = new Date();
  const window = REASON_WINDOW[c.reason];
  if (window === 'CHANGE_OF_MIND' && now > w.changeOfMindUntil) throw unprocessable(`The ${w.days}-day window for changing your mind ended on ${formatSaDateTime(w.changeOfMindUntil)}.`, { fields: { reason: 'Window closed.' } });
  if (window === 'FAULTY' && now > w.faultyUntil) throw unprocessable(`The ${w.months}-month window for faulty goods ended on ${formatSaDateTime(w.faultyUntil)}.`, { fields: { reason: 'Window closed.' } });
  const avail = await returnableQuantities(sub.id);
  for (const l of c.items) {
    const a = avail.find((x) => x.item.id === l.orderItemId);
    if (!a) throw notFound('Item');
    if (l.quantity > a.left) throw unprocessable(`You can return at most ${a.left} of “${a.item.name}”.`, { fields: { items: 'Too many.' } });
    if (window === 'CHANGE_OF_MIND' && !a.changeOfMindAllowed) throw unprocessable(`“${a.item.name}” cannot be returned because you changed your mind. You can still return it if it is faulty.`);
  }
  if (c.method === 'RETAIL_POINT_DROP_OFF') {
    const rp = c.retailPointId ? await prisma.retailPoint.findFirst({ where: { id: c.retailPointId, active: true } }) : null;
    if (!rp) throw unprocessable('Choose a Retail Point to drop the parcel off at.', { fields: { retailPointId: 'Required.' } });
  }
  const after: After = [];
  const created = await prisma.$transaction(async (tx) => {
    const x = await tx.returnRequest.create({
      data: {
        reference: await nextReference(tx, 'RET'), orderId: sub.orderId, vendorOrderId: sub.id, kind: 'CUSTOMER', reason: c.reason, window, details: c.details ?? null, method: c.method,
        dropOffRetailPointId: c.method === 'RETAIL_POINT_DROP_OFF' ? c.retailPointId : null, pickupAddress: c.method === 'PICKUP' ? (sub.order.shippingAddress as Prisma.InputJsonValue | undefined) : undefined,
        requestedById: c.customerUserId, items: { create: c.items.map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity })) },
      },
      include: returnInclude,
    });
    await advance(tx, sub, 'RETURN_REQUESTED', actor, { type: 'RETURN_REQUESTED', message: 'A return was requested.', source: 'STAFF' }, c.details ?? 'Customer requested a return');
    return x;
  });
  const u = await prisma.user.findUniqueOrThrow({ where: { id: c.customerUserId } });
  after.push(async () => { await notify('return.requested', { userId: u.id, email: sub.order.email }, { firstName: u.firstName, reference: created.reference, orderNumber: sub.order.orderNumber }, `/account/returns/${created.reference}`); });
  await runAfter(after);
  return created;
}

const backTo = (deliveryMethod: string) => (deliveryMethod === 'RETAIL_POINT' ? 'COLLECTED_BY_CUSTOMER' : 'DELIVERED') as 'DELIVERED' | 'COLLECTED_BY_CUSTOMER';

/** The customer takes the request back (only while it is waiting for a decision). */
export async function cancelReturn(reference: string, customerId: string, actor: Actor) {
  const x = await prisma.returnRequest.findFirst({ where: { reference, order: { customerId }, kind: 'CUSTOMER' }, include: { vendorOrder: { include: { order: true } } } });
  if (!x) throw notFound('Return');
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.returnRequest.updateMany({ where: { id: x.id, status: 'REQUESTED' }, data: { status: 'CANCELLED' } });
    if (count !== 1) throw conflict('Only a return that has not been decided yet can be cancelled.');
    await advance(tx, x.vendorOrder, backTo(x.vendorOrder.order.deliveryMethod), actor, { type: 'RETURN_CANCELLED', message: 'The return request was cancelled.', source: 'STAFF' });
  });
}

async function returnWarehouseFor(tx: Tx, sub: { warehouseId: string | null; order: { shippingAddress: unknown; retailPointId: string | null } }) {
  if (sub.warehouseId) return sub.warehouseId;
  const province = (sub.order.shippingAddress as { province?: string } | null)?.province;
  const w = (province ? await tx.warehouse.findFirst({ where: { active: true, province: { name: { equals: province, mode: 'insensitive' } } } }) : null) ?? (await tx.warehouse.findFirst({ where: { active: true }, orderBy: { code: 'asc' } }));
  if (!w) throw conflict('No warehouse is set up to receive returns.');
  return w.id;
}

export async function decideReturn(id: string, decision: 'approve' | 'reject', note: string | undefined, warehouseId: string | undefined, actor: Actor) {
  const x = await prisma.returnRequest.findUnique({ where: { id }, include: { vendorOrder: { include: { order: { include: { customer: { include: { user: true } } } } } } } });
  if (!x || x.kind !== 'CUSTOMER') throw notFound('Return');
  const after: After = [];
  const sub = x.vendorOrder;
  const u = sub.order.customer.user;
  let nextStep = '';
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.returnRequest.updateMany({ where: { id: x.id, status: 'REQUESTED' }, data: { status: decision === 'approve' ? 'APPROVED' : 'REJECTED', decidedById: actor.id, decidedAt: new Date(), decisionNote: note ?? null } });
    if (count !== 1) throw conflict('This return has already been decided.');
    if (decision === 'reject') {
      await advance(tx, sub, backTo(sub.order.deliveryMethod), actor, { type: 'RETURN_REJECTED', message: 'The return request was declined.', source: 'STAFF' }, note ?? 'Return declined');
      nextStep = note ? `Reason: ${note}` : 'Please contact support if you have questions.';
      return;
    }
    const wid = warehouseId ?? (await returnWarehouseFor(tx, sub));
    await tx.returnRequest.update({ where: { id: x.id }, data: { warehouseId: wid } });
    await tx.shipmentEvent.create({ data: { vendorOrderId: sub.id, type: 'RETURN_APPROVED', message: 'Your return was approved.', source: 'STAFF', actorId: actor.id, actorRole: actor.role } });
    if (x.method === 'PICKUP') {
      const wh = await tx.warehouse.findUniqueOrThrow({ where: { id: wid } });
      const sh = await createShipment(tx, { vendorOrderId: sub.id, kind: 'CUSTOMER_RETURN', fromLabel: 'Customer address', toLabel: wh.name, toWarehouseId: wid, returnRequestId: x.id });
      after.push(async () => { await sendToProvider(sh.id); });
      nextStep = 'A driver will collect the parcel from your address. Please pack it securely.';
    } else {
      const rp = x.dropOffRetailPointId ? await tx.retailPoint.findUnique({ where: { id: x.dropOffRetailPointId } }) : null;
      nextStep = `Please take the parcel to ${rp?.name ?? 'the Retail Point you chose'} and give them your return reference ${x.reference}.`;
    }
  });
  after.push(async () => { await notify('return.decision', { userId: u.id, email: sub.order.email }, { firstName: u.firstName, reference: x.reference, decision: decision === 'approve' ? 'approved' : 'declined', nextStep }, `/account/returns/${x.reference}`); });
  await runAfter(after);
  return prisma.returnRequest.findUniqueOrThrow({ where: { id }, include: returnInclude });
}

/** Retail Point operator takes in a customer's approved return (return fee recorded) and a task to the warehouse is created. */
export async function dropOffReturn(reference: string, retailPointIds: string[] | null, actor: Actor) {
  const x = await prisma.returnRequest.findUnique({ where: { reference }, include: { vendorOrder: true } });
  if (!x || x.kind !== 'CUSTOMER' || x.method !== 'RETAIL_POINT_DROP_OFF' || !x.dropOffRetailPointId) throw notFound('Return');
  if (retailPointIds && !retailPointIds.includes(x.dropOffRetailPointId)) throw notFound('Return');
  const after: After = [];
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.returnRequest.updateMany({ where: { id: x.id, status: 'APPROVED' }, data: { status: 'IN_TRANSIT', inTransitAt: new Date() } });
    if (count !== 1) throw conflict('This return is not waiting to be dropped off.');
    const rp = await tx.retailPoint.findUniqueOrThrow({ where: { id: x.dropOffRetailPointId! } });
    await advance(tx, x.vendorOrder, 'RETURN_IN_TRANSIT', actor, { type: 'RETURN_DROPPED_OFF', message: `Return dropped off at ${rp.name}.`, location: rp.name, source: 'SCAN' });
    await recordRetailPointFee(tx, rp, 'RETURN', { vendorOrderId: x.vendorOrderId, returnRequestId: x.id }, actor.id);
    const wid = x.warehouseId ?? (await returnWarehouseFor(tx, { ...x.vendorOrder, order: { shippingAddress: null, retailPointId: null } }));
    const wh = await tx.warehouse.findUniqueOrThrow({ where: { id: wid } });
    await tx.returnRequest.update({ where: { id: x.id }, data: { warehouseId: wid } });
    const sh = await createShipment(tx, { vendorOrderId: x.vendorOrderId, kind: 'CUSTOMER_RETURN', fromLabel: rp.name, toLabel: wh.name, fromRetailPointId: rp.id, toWarehouseId: wid, returnRequestId: x.id });
    after.push(async () => { await sendToProvider(sh.id); });
  });
  await runAfter(after);
}

export interface ReceiveLine {
  itemId: string;
  receivedQty: number;
  outcome?: 'RESTOCK' | 'DAMAGED';
  note?: string;
}

/**
 * The warehouse checks a returned parcel in. Restocked units go back on the shelf and damaged ones are counted
 * as damaged (both in the ledger). Nothing is refunded here: the return is marked refund_status = PENDING_MODULE_4
 * and a "return.received" event is emitted for Module 4.
 */
export async function receiveReturn(id: string, lines: ReceiveLine[], actor: Actor): Promise<ReturnRequest> {
  const x = await prisma.returnRequest.findUnique({ where: { id }, include: { items: { include: { orderItem: true } }, vendorOrder: { include: { order: { include: { customer: { include: { user: true } } } } } } } });
  if (!x) throw notFound('Return');
  if (x.status !== 'IN_TRANSIT') throw conflict('This return is not on its way to the warehouse.');
  const byId = new Map(x.items.map((i) => [i.id, i]));
  for (const l of lines) {
    const it = byId.get(l.itemId);
    if (!it) throw notFound('Return item');
    if (l.receivedQty < 0 || l.receivedQty > it.quantity) throw unprocessable(`“${it.orderItem.name}”: received must be between 0 and ${it.quantity}.`);
    if (l.receivedQty > 0 && !l.outcome) throw unprocessable(`Choose restock or damaged for “${it.orderItem.name}”.`);
  }
  if (new Set(lines.map((l) => l.itemId)).size !== x.items.length) throw unprocessable('Check in every item on the return (use 0 for anything that did not arrive).');
  const after: After = [];
  const sub = x.vendorOrder;
  let receivedAll = true;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.returnRequest.updateMany({ where: { id: x.id, status: 'IN_TRANSIT' }, data: { status: 'RECEIVED', receivedAt: new Date(), receivedById: actor.id } });
    if (count !== 1) throw conflict('This return was changed by someone else. Refresh and try again.');
    for (const l of lines) {
      const it = byId.get(l.itemId)!;
      if (l.receivedQty < it.quantity) receivedAll = false;
      await tx.returnItem.update({ where: { id: it.id }, data: { receivedQty: l.receivedQty, outcome: l.outcome ?? null, outcomeNote: l.note ?? null } });
      if (l.receivedQty > 0 && sub.fulfilment === 'WAREHOUSE' && x.warehouseId) {
        // Goods that Martify stores go back on the shelf (or into the damaged count). Vendor-held goods are not Martify stock.
        await moveStock(tx, l.outcome === 'RESTOCK'
          ? { warehouseId: x.warehouseId, productId: it.orderItem.productId, variantId: it.orderItem.variantId, delta: l.receivedQty, type: 'return', reference: x.reference, reason: 'Return checked in: restock', note: l.note, actor }
          : { warehouseId: x.warehouseId, productId: it.orderItem.productId, variantId: it.orderItem.variantId, delta: l.receivedQty, type: 'damage', bucket: 'DAMAGED', reference: x.reference, reason: 'Return checked in: damaged', note: l.note, actor });
      }
    }
    const any = lines.some((l) => l.receivedQty > 0);
    await tx.returnRequest.update({ where: { id: x.id }, data: { refundStatus: any ? 'PENDING_MODULE_4' : 'NOT_REQUIRED' } });
    if (x.kind === 'CUSTOMER') {
      await advance(tx, sub, receivedAll ? 'RETURNED' : 'PARTIALLY_RETURNED', actor, { type: 'RETURN_RECEIVED', message: 'Your return reached our warehouse.', source: 'SCAN' });
    } else {
      await tx.shipmentEvent.create({ data: { vendorOrderId: sub.id, type: 'RETURN_RECEIVED', message: 'The parcel is back at Martify.', source: 'SCAN', actorId: actor.id, actorRole: actor.role } });
    }
  });
  const done = await prisma.returnRequest.findUniqueOrThrow({ where: { id } });
  if (done.refundStatus === 'PENDING_MODULE_4') {
    const ev = { returnId: x.id, reference: x.reference, orderId: x.orderId, vendorOrderId: x.vendorOrderId, kind: x.kind, items: lines.filter((l) => l.receivedQty > 0).map((l) => ({ orderItemId: byId.get(l.itemId)!.orderItemId, quantity: l.receivedQty, outcome: l.outcome ?? null })) };
    logisticsEvents.emit('return.received', ev);
    await handleReturnReceived(ev).catch((err) => logger.error({ err, returnId: x.id }, 'refund for a received return failed'));
  }
  if (x.kind === 'CUSTOMER') {
    const u = sub.order.customer.user;
    after.push(async () => { await notify('return.received', { userId: u.id, email: sub.order.email }, { firstName: u.firstName, reference: x.reference }, `/account/returns/${x.reference}`); });
  }
  await runAfter(after);
  return done;
}

void env;
