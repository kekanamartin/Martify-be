import crypto from 'node:crypto';
import type { OrderStatus, Prisma, Shipment, VendorOrder } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { conflict, notFound } from '../../lib/errors';
import { canTransition } from '../commerce/status';
import type { Actor, Tx } from '../commerce/common';
import { advance, notifyParcel, recordEvent, runAfter, type After } from './parcel';
import { failDelivery } from './returns-core';
import { goesToCustomer } from './shipments';
import { logisticsEvents } from './hooks';
import { SHIPDAY_EVENTS } from './shipday/types';

/**
 * The one place a delivery provider's news (Shipday webhook, mock simulator, Martify driver app) becomes
 * a change in Martify. Every move still goes through the status engine, so an event that does not fit
 * the parcel's current status is logged and ignored.
 */
export interface EventInfo {
  /** Milliseconds since 1970, from the provider. */
  time?: number | null;
  carrier?: { id?: string | number; name?: string; email?: string; phone?: string } | null;
  reason?: string | null;
  podUrls?: string[] | null;
  pod?: { name?: string | null; note?: string | null; photoKey?: string | null } | null;
  source: 'SHIPDAY' | 'DRIVER';
}

export type Outcome = { outcome: 'applied' | 'ignored'; detail: string };

const ACTORS = { SHIPDAY: { id: null, role: 'SHIPDAY' }, DRIVER: { id: null, role: 'DRIVER' } } as const;

/** Statuses a parcel may pass through on its way to the customer's door, in order. */
const TO_DOOR: OrderStatus[] = ['READY_FOR_COURIER_COLLECTION', 'COLLECTED_FROM_VENDOR', 'PACKED', 'RECEIVED_AT_DC', 'DELIVERY_FAILED', 'OUT_FOR_DELIVERY', 'DELIVERED'];

/** Moves the parcel step by step towards `target` along the allowed statuses, skipping steps the provider did not report. */
async function walkTo(tx: Tx, sub: Pick<VendorOrder, 'id' | 'orderId' | 'status'>, target: 'OUT_FOR_DELIVERY' | 'DELIVERED', actor: Actor, shipment: Shipment, source: 'SHIPDAY' | 'DRIVER') {
  let cur = sub;
  if (cur.status === target) return { moved: false, sub: cur };
  if (!TO_DOOR.includes(cur.status)) return null;
  const steps: OrderStatus[] = [];
  if (cur.status === 'READY_FOR_COURIER_COLLECTION') steps.push('COLLECTED_FROM_VENDOR');
  if (target === 'DELIVERED' && cur.status !== 'OUT_FOR_DELIVERY') steps.push('OUT_FOR_DELIVERY');
  if (target === 'OUT_FOR_DELIVERY') steps.push('OUT_FOR_DELIVERY');
  if (target === 'DELIVERED') steps.push('DELIVERED');
  const uniq = steps.filter((s, i) => steps.indexOf(s) === i && s !== cur.status);
  for (const to of uniq) {
    if (!canTransition(cur.status, to)) return null;
    const msg = { COLLECTED_FROM_VENDOR: 'Collected from the vendor.', OUT_FOR_DELIVERY: 'Out for delivery.', DELIVERED: 'Delivered.' } as Record<string, string>;
    const next = await advance(tx, cur, to, actor, { type: to === 'COLLECTED_FROM_VENDOR' ? 'COLLECTED_FROM_VENDOR' : to, message: msg[to] ?? to, shipmentId: shipment.id, source }, undefined);
    cur = next;
  }
  return { moved: true, sub: cur };
}

export async function applyProviderEvent(tx: Tx, shipment: Shipment, event: string, info: EventInfo, after: After): Promise<Outcome> {
  const actor: Actor = ACTORS[info.source];
  const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: shipment.vendorOrderId } });
  const at = info.time ? new Date(info.time) : new Date();
  const toCustomer = goesToCustomer(shipment);
  const log = (type: string, message: string, extra: { visible?: boolean; internal?: Prisma.InputJsonValue } = {}) =>
    recordEvent(tx, { vendorOrderId: sub.id, shipmentId: shipment.id, type, message, source: info.source, visible: extra.visible ?? true, internal: extra.internal, location: null });

  switch (event) {
    case 'ORDER_ASSIGNED':
    case 'ORDER_ACCEPTED_AND_STARTED': {
      let driverId = shipment.driverId;
      if (info.carrier?.email) {
        const u = await tx.user.findFirst({ where: { email: { equals: info.carrier.email, mode: 'insensitive' } }, include: { deliveryPartner: true } });
        driverId = u?.deliveryPartner?.id ?? driverId;
      }
      if (shipment.status === 'CREATED' || shipment.status === 'ASSIGNED') await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'ASSIGNED', driverId } });
      else return { outcome: 'ignored', detail: `Shipment is already ${shipment.status}.` };
      await log('DRIVER_ASSIGNED', 'A driver has been assigned to your parcel.', { internal: { carrier: info.carrier?.name ?? null } });
      return { outcome: 'applied', detail: 'driver assigned' };
    }
    case 'ORDER_PIKEDUP': {
      if (!['CREATED', 'ASSIGNED'].includes(shipment.status)) return { outcome: 'ignored', detail: `Shipment is already ${shipment.status}.` };
      await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'PICKED_UP', pickedUpAt: at } });
      if (shipment.kind === 'VENDOR_PICKUP') {
        if (sub.status === 'READY_FOR_COURIER_COLLECTION') {
          await advance(tx, sub, 'COLLECTED_FROM_VENDOR', actor, { type: 'COLLECTED_FROM_VENDOR', message: 'Collected from the vendor.', shipmentId: shipment.id, source: info.source });
          after.push(() => notifyParcel(sub.id, 'Your parcel was collected from the vendor.'));
          return { outcome: 'applied', detail: 'collected from vendor' };
        }
        return { outcome: 'ignored', detail: `Parcel is ${sub.status}, not waiting for the courier.` };
      }
      if (shipment.kind === 'CUSTOMER_RETURN') {
        if (sub.status === 'RETURN_REQUESTED') {
          await advance(tx, sub, 'RETURN_IN_TRANSIT', actor, { type: 'RETURN_PICKED_UP', message: 'Your return was collected.', shipmentId: shipment.id, source: info.source });
          if (shipment.returnRequestId) await tx.returnRequest.updateMany({ where: { id: shipment.returnRequestId, status: 'APPROVED' }, data: { status: 'IN_TRANSIT', inTransitAt: at } });
          return { outcome: 'applied', detail: 'return collected' };
        }
        return { outcome: 'ignored', detail: `Parcel is ${sub.status}.` };
      }
      if (shipment.kind === 'HOME_DELIVERY' && sub.status === 'READY_FOR_COURIER_COLLECTION') {
        await advance(tx, sub, 'COLLECTED_FROM_VENDOR', actor, { type: 'PICKED_UP', message: `Picked up by the courier at ${shipment.fromLabel}.`, shipmentId: shipment.id, source: info.source });
        after.push(() => notifyParcel(sub.id, 'Your parcel was picked up by the courier.'));
        return { outcome: 'applied', detail: 'picked up' };
      }
      await log('PICKED_UP', `Collected by the courier at ${shipment.fromLabel}.`);
      return { outcome: 'applied', detail: 'picked up' };
    }
    case 'ORDER_ONTHEWAY': {
      if (['DELIVERED', 'FAILED', 'CANCELLED', 'ARRIVED'].includes(shipment.status)) return { outcome: 'ignored', detail: `Shipment is already ${shipment.status}.` };
      await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'IN_TRANSIT', pickedUpAt: shipment.pickedUpAt ?? at } });
      if (toCustomer) {
        const r = await walkTo(tx, sub, 'OUT_FOR_DELIVERY', actor, shipment, info.source);
        if (!r) return { outcome: 'ignored', detail: `Parcel is ${sub.status}, which cannot go out for delivery.` };
        if (r.moved) after.push(() => notifyParcel(sub.id, 'Your parcel is out for delivery.', { sms: true }));
        return { outcome: 'applied', detail: r.moved ? 'out for delivery' : 'already out for delivery' };
      }
      await log('IN_TRANSIT', `On its way to ${shipment.toLabel}.`);
      return { outcome: 'applied', detail: 'in transit' };
    }
    case 'ORDER_COMPLETED': {
      if (['DELIVERED', 'ARRIVED', 'FAILED', 'CANCELLED'].includes(shipment.status)) return { outcome: 'ignored', detail: `Shipment is already ${shipment.status}.` };
      if (toCustomer) {
        const r = await walkTo(tx, sub, 'DELIVERED', actor, shipment, info.source);
        if (!r) return { outcome: 'ignored', detail: `Parcel is ${sub.status}, which cannot be delivered.` };
        await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'DELIVERED', deliveredAt: at, podAt: at, podName: info.pod?.name ?? null, podNote: info.pod?.note ?? (info.podUrls?.length ? `Proof of delivery: ${info.podUrls.join(' ')}` : null), podPhotoKey: info.pod?.photoKey ?? null } });
        await tx.vendorOrder.update({ where: { id: sub.id }, data: { deliveredAt: at } });
        after.push(() => notifyParcel(sub.id, 'Your parcel was delivered. Thank you for shopping with Martify.', { sms: true }));
        after.push(async () => { logisticsEvents.emit('parcel.delivered', { vendorOrderId: sub.id, orderId: sub.orderId, deliveredAt: at }); });
        return { outcome: 'applied', detail: 'delivered' };
      }
      // A leg to a DC, Retail Point or warehouse: the scan at the other end is the proof that it arrived.
      await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'ARRIVED', deliveredAt: at } });
      await log('ARRIVED', `Arrived at ${shipment.toLabel}.`, { visible: false, internal: { waitingForScan: true } });
      return { outcome: 'applied', detail: 'arrived, waiting for the scan' };
    }
    case 'ORDER_FAILED':
    case 'ORDER_INCOMPLETE': {
      if (['DELIVERED', 'ARRIVED', 'FAILED', 'CANCELLED'].includes(shipment.status)) return { outcome: 'ignored', detail: `Shipment is already ${shipment.status}.` };
      const reason = (info.reason ?? '').trim() || 'The driver could not complete the delivery.';
      await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'FAILED', failureReason: reason } });
      if (toCustomer) {
        const walked = sub.status === 'OUT_FOR_DELIVERY' ? { sub } : await walkTo(tx, sub, 'OUT_FOR_DELIVERY', actor, shipment, info.source);
        if (!walked) return { outcome: 'ignored', detail: `Parcel is ${sub.status}, which cannot fail delivery.` };
        await failDelivery(tx, walked.sub as VendorOrder, shipment, reason, actor, after);
        return { outcome: 'applied', detail: 'delivery failed' };
      }
      await log('TASK_FAILED', `The delivery task to ${shipment.toLabel} failed: ${reason}`, { visible: false });
      return { outcome: 'applied', detail: 'task failed (staff notified)' };
    }
    case 'ORDER_POD_UPLOAD': {
      await tx.shipment.update({ where: { id: shipment.id }, data: { podNote: info.podUrls?.length ? `Proof of delivery: ${info.podUrls.join(' ')}` : shipment.podNote } });
      await log('POD_UPLOADED', 'Proof of delivery uploaded.', { visible: false });
      return { outcome: 'applied', detail: 'proof of delivery saved' };
    }
    case 'ORDER_DELETE':
    case 'ORDER_UNASSIGNED':
    case 'ORDER_INSERTED':
    case 'ORDER_PIKEDUP_REMOVED':
    case 'ORDER_ONTHEWAY_REMOVED': {
      await log(event, `Shipday reported ${event}. No change was made.`, { visible: false });
      return { outcome: 'applied', detail: 'logged for staff, no change' };
    }
    default:
      return { outcome: 'ignored', detail: 'Unknown event.' };
  }
}

// ───────────────────────────── the Shipday webhook

export const webhookSchema = z
  .object({
    event: z.string().min(1).max(60),
    order: z.object({ id: z.union([z.string(), z.number()]).optional(), order_number: z.string().optional(), orderNumber: z.string().optional(), order_status: z.string().optional() }).passthrough().optional(),
    carrier: z.object({ id: z.union([z.string(), z.number()]).optional(), name: z.string().optional(), email: z.string().optional(), phone: z.string().optional() }).passthrough().nullish(),
    time: z.number().optional(),
    timestamp: z.number().optional(),
    podUrls: z.array(z.string()).optional(),
    reason: z.string().optional(),
    note: z.string().optional(),
  })
  .passthrough();
export type WebhookPayload = z.infer<typeof webhookSchema>;

const stable = (v: unknown): string => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v));

/** The same event always produces the same key, so a repeat is recognised. */
export function eventKey(payload: WebhookPayload) {
  const id = String(payload.order?.id ?? payload.order?.order_number ?? payload.order?.orderNumber ?? '');
  const time = payload.time ?? payload.timestamp;
  return crypto.createHash('sha256').update(`${id}|${payload.event}|${time ?? stable(payload)}`).digest('hex');
}

export interface WebhookResult {
  status: 'applied' | 'ignored' | 'duplicate' | 'unknown_order';
  detail?: string;
}

/**
 * Handles one provider event exactly once. The event key is saved in the same transaction as the
 * changes, so a repeated call finds the key and changes nothing a second time.
 */
export async function handleShipdayEvent(payload: WebhookPayload, source: 'SHIPDAY' | 'DRIVER' = 'SHIPDAY'): Promise<WebhookResult> {
  const key = eventKey(payload);
  const providerOrderId = payload.order?.id != null ? String(payload.order.id) : null;
  const orderNumber = payload.order?.order_number ?? payload.order?.orderNumber ?? null;
  const after: After = [];
  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.shipmentWebhookEvent.createMany({ data: [{ eventKey: key, providerOrderId, event: payload.event, outcome: 'received', payload: payload as Prisma.InputJsonValue }], skipDuplicates: true });
    if (claimed.count === 0) return { status: 'duplicate' } as WebhookResult;
    let shipment = providerOrderId ? await tx.shipment.findUnique({ where: { providerOrderId } }) : null;
    if (!shipment && orderNumber) {
      // Fall back to Martify's tracking number, which was sent as Shipday's order number: use the newest open leg.
      const sub = await tx.vendorOrder.findUnique({ where: { trackingNumber: orderNumber.toUpperCase() } });
      if (sub) shipment = await tx.shipment.findFirst({ where: { vendorOrderId: sub.id, status: { notIn: ['DELIVERED', 'ARRIVED', 'CANCELLED', 'FAILED'] } }, orderBy: { createdAt: 'desc' } });
    }
    if (!shipment) {
      await tx.shipmentWebhookEvent.update({ where: { eventKey: key }, data: { outcome: 'unknown_order', detail: 'No matching shipment.' } });
      return { status: 'unknown_order' } as WebhookResult;
    }
    const r = await applyProviderEvent(tx, shipment, payload.event, { time: payload.time ?? payload.timestamp, carrier: payload.carrier ?? null, reason: payload.reason ?? payload.note ?? null, podUrls: payload.podUrls ?? null, source }, after);
    await tx.shipmentWebhookEvent.update({ where: { eventKey: key }, data: { outcome: r.outcome, detail: r.detail } });
    return { status: r.outcome, detail: r.detail } as WebhookResult;
  }, { timeout: 30_000 });
  await runAfter(after);
  return result;
}

export const knownEvent = (e: string) => (SHIPDAY_EVENTS as readonly string[]).includes(e);

// ───────────────────────────── mock simulator and driver actions (same code path)

/** Sends a synthetic Shipday event for a shipment (development only). */
export async function simulateEvent(shipmentId: string, event: (typeof SHIPDAY_EVENTS)[number], extra: { reason?: string; carrier?: WebhookPayload['carrier'] } = {}) {
  const s = await prisma.shipment.findUnique({ where: { id: shipmentId } });
  if (!s) throw notFound('Shipment');
  if (s.provider !== 'MOCK') throw conflict('This shipment belongs to the real Shipday. Move it from Shipday.');
  if (!s.providerOrderId) throw conflict('The delivery task has not been created yet.');
  return handleShipdayEvent({ event, order: { id: s.providerOrderId }, carrier: extra.carrier ?? null, reason: extra.reason, time: Date.now() + Math.floor(Math.random() * 1000) }, 'SHIPDAY');
}

const NEXT_EVENT: Partial<Record<Shipment['status'], (typeof SHIPDAY_EVENTS)[number]>> = {
  CREATED: 'ORDER_ASSIGNED', ASSIGNED: 'ORDER_PIKEDUP', PICKED_UP: 'ORDER_ONTHEWAY', IN_TRANSIT: 'ORDER_COMPLETED',
};

/** Moves a mock delivery one step on: assigned, picked up, on the way, completed. */
export async function advanceSimulated(shipmentId: string) {
  const s = await prisma.shipment.findUnique({ where: { id: shipmentId } });
  if (!s) throw notFound('Shipment');
  const next = NEXT_EVENT[s.status];
  if (!next) throw conflict(`This shipment is ${s.status.toLowerCase()} and cannot move on.`);
  let carrier: WebhookPayload['carrier'] = null;
  if (next === 'ORDER_ASSIGNED') {
    const d = s.driverId ? await prisma.deliveryPartner.findUnique({ where: { id: s.driverId }, include: { user: true } }) : await prisma.deliveryPartner.findFirst({ where: { active: true }, include: { user: true }, orderBy: { createdAt: 'asc' } });
    if (d) carrier = { id: d.id, name: `${d.user.firstName} ${d.user.lastName}`, email: d.user.email };
  }
  const res = await simulateEvent(shipmentId, next, { carrier });
  return { event: next, ...res };
}

/** Makes a mock delivery fail (driver could not deliver). */
export async function failSimulated(shipmentId: string, reason: string) {
  const res = await simulateEvent(shipmentId, 'ORDER_FAILED', { reason });
  return { event: 'ORDER_FAILED', ...res };
}

// ───────────────────────────── driver actions (Martify delivery-partner API)

/** A driver's action on their own task, through the same code path as a Shipday event. A move that does not fit is refused. */
export async function applyDriverEvent(shipmentId: string, event: (typeof SHIPDAY_EVENTS)[number], info: Omit<EventInfo, 'source'>) {
  const after: After = [];
  const out = await prisma.$transaction(async (tx) => {
    const s = await tx.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    const r = await applyProviderEvent(tx, s, event, { ...info, source: 'DRIVER' }, after);
    if (r.outcome === 'applied') await tx.shipmentEvent.create({ data: { vendorOrderId: s.vendorOrderId, shipmentId: s.id, type: `DRIVER_${event.replace('ORDER_', '')}`, message: `Driver update: ${event}`, source: 'DRIVER', visible: false, actorRole: 'DRIVER' } });
    return r;
  }, { timeout: 30_000 });
  await runAfter(after);
  return out;
}
