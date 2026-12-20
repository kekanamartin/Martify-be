import type { OrderStatus, Prisma, VendorOrder } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { notify } from '../../services/notifications';
import { STATUS_LABEL } from '../commerce/status';
import { refreshMasterStatus, transition } from '../commerce/orders';
import type { Actor, Tx } from '../commerce/common';

/** One line on a parcel's public tracking: `message` and `location` are shown to the customer, `internal` never is. */
export interface EventInput {
  vendorOrderId: string;
  shipmentId?: string | null;
  type: string;
  message: string;
  location?: string | null;
  source: 'SCAN' | 'SHIPDAY' | 'DRIVER' | 'SYSTEM' | 'STAFF';
  actor?: Actor;
  internal?: Prisma.InputJsonValue;
  /** False keeps the line staff-only (not shown on public tracking). */
  visible?: boolean;
}

export const recordEvent = (tx: Tx, e: EventInput) =>
  tx.shipmentEvent.create({
    data: {
      vendorOrderId: e.vendorOrderId, shipmentId: e.shipmentId ?? null, type: e.type, message: e.message, location: e.location ?? null,
      source: e.source, actorId: e.actor?.id ?? null, actorRole: e.actor?.role ?? null, internal: e.internal, visible: e.visible ?? true,
    },
  });

/**
 * Moves a parcel through the existing status engine (so an impossible move is refused), refreshes the
 * master order and records the scan as a tracking event, all in the caller's transaction.
 */
export async function advance(tx: Tx, sub: Pick<VendorOrder, 'id' | 'orderId' | 'status'>, to: OrderStatus, actor: Actor, event: Omit<EventInput, 'vendorOrderId' | 'actor'>, reason?: string | null) {
  const next = await transition(tx, sub, to, actor, reason ?? event.message);
  await refreshMasterStatus(tx, sub.orderId, actor);
  await recordEvent(tx, { ...event, vendorOrderId: sub.id, actor });
  return next;
}

/** Work to run after the transaction commits (messages never run inside a transaction). */
export type After = (() => Promise<void>)[];

export async function runAfter(after: After) {
  for (const fn of after) await fn().catch((err) => logger.error({ err }, 'logistics follow-up failed'));
}

/** Tells the customer about a parcel step by email and in the app, and by SMS when `sms` is true. */
export async function notifyParcel(vendorOrderId: string, message: string, opts: { sms?: boolean } = {}) {
  const sub = await prisma.vendorOrder.findUnique({ where: { id: vendorOrderId }, include: { order: { include: { customer: { include: { user: true } } } } } });
  if (!sub) return;
  const u = sub.order.customer.user;
  await notify(
    'parcel.update',
    { userId: u.id, email: sub.order.email, mobile: opts.sms ? (sub.order.phone ?? u.mobile) : null },
    { firstName: u.firstName, orderNumber: sub.order.orderNumber, trackingNumber: sub.trackingNumber, message, orderLink: `${env.APP_URL}/account/orders/${sub.order.orderNumber}` },
    `/account/orders/${sub.order.orderNumber}`,
  );
}

export const label = (s: OrderStatus) => STATUS_LABEL[s];

/** Finds a parcel by the tracking number printed on its label (or its sub-order number). */
export async function findParcel(code: string) {
  const key = code.trim().toUpperCase();
  return prisma.vendorOrder.findFirst({ where: { OR: [{ trackingNumber: key }, { subOrderNumber: key }] }, include: { order: { include: { retailPoint: true } }, items: true, vendor: { select: { businessName: true } } } });
}
