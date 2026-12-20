import type { Shipment, ShipmentKind } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import type { Tx } from '../commerce/common';
import { provider } from './shipday';
import type { TaskInput } from './shipday/types';
import { recordEvent } from './parcel';

export interface NewShipment {
  vendorOrderId: string;
  kind: ShipmentKind;
  fromLabel: string;
  toLabel: string;
  fromWarehouseId?: string | null;
  fromDcId?: string | null;
  fromRetailPointId?: string | null;
  toDcId?: string | null;
  toRetailPointId?: string | null;
  toWarehouseId?: string | null;
  manifestId?: string | null;
  returnRequestId?: string | null;
  attempt?: number;
  driverId?: string | null;
}

/** Records one leg of a parcel's journey. The provider task is created after the transaction commits (see sendToProvider). */
export async function createShipment(tx: Tx, n: NewShipment): Promise<Shipment> {
  const s = await tx.shipment.create({
    data: {
      vendorOrderId: n.vendorOrderId, kind: n.kind, provider: provider().name, fromLabel: n.fromLabel, toLabel: n.toLabel,
      fromWarehouseId: n.fromWarehouseId ?? null, fromDcId: n.fromDcId ?? null, fromRetailPointId: n.fromRetailPointId ?? null,
      toDcId: n.toDcId ?? null, toRetailPointId: n.toRetailPointId ?? null, toWarehouseId: n.toWarehouseId ?? null,
      manifestId: n.manifestId ?? null, returnRequestId: n.returnRequestId ?? null, attempt: n.attempt ?? 1, driverId: n.driverId ?? null,
      status: n.driverId ? 'ASSIGNED' : 'CREATED',
    },
  });
  await recordEvent(tx, { vendorOrderId: n.vendorOrderId, shipmentId: s.id, type: 'SHIPMENT_CREATED', message: `Delivery task created: ${n.fromLabel} to ${n.toLabel}.`, source: 'SYSTEM', visible: false });
  return s;
}

/** True when the shipment ends at the customer's door (home delivery, or a vendor sending straight to the customer). */
export const goesToCustomer = (s: Pick<Shipment, 'kind' | 'toDcId' | 'toRetailPointId' | 'toWarehouseId'>) =>
  s.kind === 'HOME_DELIVERY' || (s.kind === 'VENDOR_PICKUP' && !s.toDcId && !s.toRetailPointId && !s.toWarehouseId);

type Place = { name: string; address: string; phone?: string | null };
const joinAddress = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(', ');

async function ends(s: Shipment): Promise<{ pickup: Place; dropoff: Place & { email?: string | null }; weightKg: number; trackingNumber: string }> {
  const sub = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: s.vendorOrderId }, include: { vendor: true, order: true } });
  const a = (sub.order.shippingAddress ?? {}) as { recipient?: string; phone?: string; line1?: string; line2?: string; suburb?: string; city?: string; province?: string; postalCode?: string };
  const customer: Place & { email: string } = { name: a.recipient ?? 'Customer', phone: a.phone ?? sub.order.phone, email: sub.order.email, address: joinAddress(a.line1, a.line2, a.suburb, a.city, a.province, a.postalCode) };
  const warehouse = async (id: string) => { const w = await prisma.warehouse.findUniqueOrThrow({ where: { id } }); return { name: w.name, address: joinAddress(w.address, w.city) }; };
  const dc = async (id: string) => { const d = await prisma.distributionCentre.findUniqueOrThrow({ where: { id } }); return { name: d.name, address: d.city }; };
  const rp = async (id: string) => { const r = await prisma.retailPoint.findUniqueOrThrow({ where: { id } }); return { name: r.name, address: joinAddress(r.address, r.suburb, r.city, r.postalCode), phone: r.phone }; };
  const vendor: Place = { name: sub.vendor.businessName, address: joinAddress(sub.vendor.addressLine1, sub.vendor.city, sub.vendor.province, sub.vendor.postalCode), phone: sub.vendor.mobile };
  const pickup = s.fromWarehouseId ? await warehouse(s.fromWarehouseId) : s.fromDcId ? await dc(s.fromDcId) : s.fromRetailPointId ? await rp(s.fromRetailPointId) : s.kind === 'VENDOR_PICKUP' ? vendor : customer;
  const dropoff = s.toDcId ? await dc(s.toDcId) : s.toRetailPointId ? await rp(s.toRetailPointId) : s.toWarehouseId ? await warehouse(s.toWarehouseId) : customer;
  return { pickup, dropoff: { ...dropoff, email: 'email' in dropoff ? (dropoff as { email?: string }).email : null }, weightKg: Number(sub.packedWeightKg ?? sub.weightKg), trackingNumber: sub.trackingNumber };
}

/**
 * Asks the delivery provider (Shipday or the mock) to create the task. Safe to call again: a shipment
 * that already has a provider id is left alone. A failure is logged and retried by a background job.
 */
export async function sendToProvider(shipmentId: string): Promise<Shipment | null> {
  const s = await prisma.shipment.findUnique({ where: { id: shipmentId } });
  if (!s || s.providerOrderId || s.status === 'CANCELLED') return s;
  try {
    const e = await ends(s);
    const input: TaskInput = { shipmentId: s.id, trackingNumber: e.trackingNumber, kind: s.kind, pickup: e.pickup, dropoff: e.dropoff, weightKg: e.weightKg };
    const r = await provider().createTask(input);
    return await prisma.$transaction(async (tx) => {
      const { count } = await tx.shipment.updateMany({ where: { id: s.id, providerOrderId: null }, data: { providerOrderId: r.providerOrderId, trackingUrl: r.trackingUrl ?? null, provider: provider().name } });
      if (count === 1) {
        await tx.vendorOrder.update({ where: { id: s.vendorOrderId }, data: { courierReference: r.providerOrderId } });
        await recordEvent(tx, { vendorOrderId: s.vendorOrderId, shipmentId: s.id, type: 'TASK_SENT', message: 'Delivery task sent to the courier.', source: 'SYSTEM', visible: false, internal: { providerOrderId: r.providerOrderId } });
      }
      return tx.shipment.findUniqueOrThrow({ where: { id: s.id } });
    });
  } catch (err) {
    logger.error({ err, shipmentId }, 'could not create the delivery task');
    return s;
  }
}

/** Background job: retries delivery tasks that could not be created earlier (for example when Shipday was unreachable). */
export async function retryMissingTasks(now = new Date()) {
  const stale = await prisma.shipment.findMany({ where: { providerOrderId: null, status: { in: ['CREATED', 'ASSIGNED'] }, createdAt: { lt: new Date(now.getTime() - 60_000) } }, select: { id: true }, take: 50 });
  for (const s of stale) await sendToProvider(s.id);
  return { retried: stale.length };
}
