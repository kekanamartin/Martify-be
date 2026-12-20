import type { Manifest, ManifestKind } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { SYSTEM, type Tx } from '../commerce/common';
import { advance, runAfter, type After } from './parcel';
import { createShipment, sendToProvider } from './shipments';
import { nextReference } from './references';

/** The distribution centre that serves a province (falls back to the one linked to the warehouse, then any active one). */
export async function dcFor(tx: Tx, opts: { provinceId?: string | null; warehouseId?: string | null }) {
  const byProvince = opts.provinceId ? await tx.distributionCentre.findFirst({ where: { provinceId: opts.provinceId, active: true }, orderBy: { code: 'asc' } }) : null;
  if (byProvince) return byProvince;
  const byWarehouse = opts.warehouseId ? await tx.distributionCentre.findFirst({ where: { warehouseId: opts.warehouseId, active: true }, orderBy: { code: 'asc' } }) : null;
  return byWarehouse ?? tx.distributionCentre.findFirst({ where: { active: true }, orderBy: { code: 'asc' } });
}

/** The open manifest for a route (created if there is none); parcels are added to it until it is sealed or dispatched. */
export async function openManifest(tx: Tx, kind: ManifestKind, route: { fromWarehouseId?: string | null; fromDcId?: string | null; toDcId?: string | null; toRetailPointId?: string | null; routeName?: string | null }, createdById?: string | null): Promise<Manifest> {
  const found = await tx.manifest.findFirst({
    where: { kind, status: 'OPEN', fromWarehouseId: route.fromWarehouseId ?? null, fromDcId: route.fromDcId ?? null, toDcId: route.toDcId ?? null, toRetailPointId: route.toRetailPointId ?? null },
    orderBy: { createdAt: 'desc' },
  });
  if (found) return found;
  return tx.manifest.create({ data: { reference: await nextReference(tx, 'MAN'), kind, fromWarehouseId: route.fromWarehouseId ?? null, fromDcId: route.fromDcId ?? null, toDcId: route.toDcId ?? null, toRetailPointId: route.toRetailPointId ?? null, routeName: route.routeName ?? null, createdById: createdById ?? null } });
}

/**
 * The vendor says a parcel is ready for the courier: create the pick-up task. A parcel for a Retail Point
 * goes to the distribution centre in that province; a home delivery goes straight to the customer.
 * Called after the status change has been saved; a failure is logged and can be repeated by staff.
 */
export async function createVendorPickup(vendorOrderId: string) {
  const after: After = [];
  try {
    await prisma.$transaction(async (tx) => {
      const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, include: { order: { include: { retailPoint: true } }, vendor: true } });
      if (sub.fulfilment !== 'VENDOR' || sub.status !== 'READY_FOR_COURIER_COLLECTION') return;
      if (await tx.shipment.findFirst({ where: { vendorOrderId, kind: 'VENDOR_PICKUP', status: { notIn: ['CANCELLED', 'FAILED'] } } })) return;
      if (sub.order.deliveryMethod === 'RETAIL_POINT' && sub.order.retailPoint) {
        const dc = await dcFor(tx, { provinceId: sub.order.retailPoint.provinceId });
        if (!dc) return;
        const sh = await createShipment(tx, { vendorOrderId, kind: 'VENDOR_PICKUP', fromLabel: sub.vendor.businessName, toLabel: dc.name, toDcId: dc.id });
        const m = await openManifest(tx, 'WAREHOUSE_TO_DC', { fromWarehouseId: null, toDcId: dc.id, routeName: 'Vendor collections' });
        await tx.manifestParcel.upsert({ where: { manifestId_vendorOrderId: { manifestId: m.id, vendorOrderId } }, update: {}, create: { manifestId: m.id, vendorOrderId } });
        await tx.shipment.update({ where: { id: sh.id }, data: { manifestId: m.id } });
        after.push(async () => { await sendToProvider(sh.id); });
      } else {
        const sh = await createShipment(tx, { vendorOrderId, kind: 'VENDOR_PICKUP', fromLabel: sub.vendor.businessName, toLabel: 'Customer address' });
        after.push(async () => { await sendToProvider(sh.id); });
      }
    });
    await runAfter(after);
  } catch (err) {
    logger.error({ err, vendorOrderId }, 'could not create the vendor pick-up task');
  }
}

export { advance, SYSTEM };
