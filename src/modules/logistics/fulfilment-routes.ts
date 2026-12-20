import { z } from 'zod';
import type { OrderStatus, Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, num, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { actorFrom, type Actor } from '../commerce/common';
import { STATUS_LABEL, labelFor } from '../commerce/status';
import { moveStock } from './ledger';
import { resolveScan } from './codes';
import { advance, notifyParcel, runAfter, type After } from './parcel';
import { needWarehouseAssignment, requireWarehouse, scopeFor, warehouseFilter } from './scope';
import { createShipment, sendToProvider } from './shipments';
import { dcFor, openManifest } from './network';
import { itemBrief } from './stock-views';

/** Warehouse fulfilment: pick list, scan-to-pick, packing with a weight check, and dispatch (which creates the shipment). */
export const fulfilmentRoutes = secureRouter('/warehouse');
const r = fulfilmentRoutes;
const portal = perm('warehouse.portal', 'logistics.manage');
const fulfil = perm('warehouse.fulfil', 'logistics.manage');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });
const actorOf = (req: Parameters<typeof actorFrom>[0]): Actor => actorFrom(req, 'WAREHOUSE');

const parcelInclude = {
  order: { select: { orderNumber: true, deliveryMethod: true, shippingAddress: true, retailPoint: { select: { id: true, name: true, city: true, provinceId: true } }, createdAt: true } },
  vendor: { select: { businessName: true } },
  items: true,
  pickLines: { orderBy: [{ storageLocationCode: 'asc' }, { id: 'asc' }] },
  shipments: { orderBy: { createdAt: 'asc' } },
  warehouse: { select: { id: true, code: true, name: true, provinceId: true } },
} satisfies Prisma.VendorOrderInclude;
type ParcelFull = Prisma.VendorOrderGetPayload<{ include: typeof parcelInclude }>;

const destination = (p: ParcelFull) => {
  if (p.order.deliveryMethod === 'RETAIL_POINT' && p.order.retailPoint) return { type: 'RETAIL_POINT' as const, name: p.order.retailPoint.name, city: p.order.retailPoint.city };
  const a = (p.order.shippingAddress ?? {}) as { city?: string; province?: string };
  return { type: 'HOME' as const, name: null, city: a.city ?? null, province: a.province ?? null };
};

const parcelView = (p: ParcelFull) => ({
  id: p.id, subOrderNumber: p.subOrderNumber, orderNumber: p.order.orderNumber, trackingNumber: p.trackingNumber, status: p.status, statusLabel: labelFor(p.status, p.fulfilment, 'staff'),
  vendor: p.vendor.businessName, warehouse: p.warehouse ? { id: p.warehouse.id, code: p.warehouse.code, name: p.warehouse.name } : null,
  deliveryMethod: p.order.deliveryMethod, destination: destination(p), units: p.items.reduce((n, i) => n + i.quantity - i.cancelledQty, 0), weightKg: num(p.weightKg),
  packedWeightKg: num(p.packedWeightKg), packageCount: p.packageCount, paidAt: p.createdAt.toISOString(), pickStartedAt: p.pickStartedAt?.toISOString() ?? null, packedAt: p.packedAt?.toISOString() ?? null, dispatchedAt: p.dispatchedAt?.toISOString() ?? null,
  courierReference: p.courierReference,
});

const VIEWS: Record<string, OrderStatus[]> = {
  to_pick: ['PAYMENT_CONFIRMED'], picking: ['PICKING'], packed: ['PACKED'],
  dispatched: ['READY_FOR_COURIER_COLLECTION', 'COLLECTED_FROM_VENDOR', 'DISPATCHED_TO_DC', 'OUT_FOR_DELIVERY', 'RECEIVED_AT_DC', 'DISPATCHED_TO_RETAIL_POINT', 'RECEIVED_AT_RETAIL_POINT', 'READY_FOR_COLLECTION', 'DELIVERED', 'COLLECTED_BY_CUSTOMER', 'DELIVERY_FAILED', 'RETURNED_TO_SENDER'],
};

r.get('/parcels', portal, validate(z.object({ view: z.enum(['to_pick', 'picking', 'packed', 'dispatched']).default('to_pick'), warehouseId: z.string().uuid().optional(), q: z.string().trim().max(40).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { view: string; warehouseId?: string; q?: string; page: number; pageSize: number };
  const scope = await scopeFor(req);
  needWarehouseAssignment(scope);
  if (q.warehouseId) requireWarehouse(scope, q.warehouseId, 'Warehouse');
  const where: Prisma.VendorOrderWhereInput = {
    fulfilment: 'WAREHOUSE', status: { in: VIEWS[q.view] }, warehouseId: q.warehouseId ?? (scope.all ? { not: null } : warehouseFilter(scope)),
    ...(q.q ? { OR: [{ subOrderNumber: { contains: q.q.toUpperCase() } }, { trackingNumber: { contains: q.q.toUpperCase() } }] } : {}),
  };
  const [total, rows] = await Promise.all([prisma.vendorOrder.count({ where }), prisma.vendorOrder.findMany({ where, include: parcelInclude, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(parcelView), total, q.page, q.pageSize));
}));

async function ownParcel(req: Parameters<typeof scopeFor>[0], id: string) {
  const p = await prisma.vendorOrder.findFirst({ where: { OR: [{ id: /^[0-9a-f-]{36}$/i.test(id) ? id : undefined }, { trackingNumber: id.toUpperCase() }], fulfilment: 'WAREHOUSE' }, include: parcelInclude });
  if (!p) throw notFound('Parcel');
  requireWarehouse(await scopeFor(req), p.warehouseId, 'Parcel');
  return p;
}

const pickView = (p: ParcelFull) => ({
  parcel: parcelView(p),
  lines: p.pickLines.map((l) => {
    const it = p.items.find((i) => i.id === l.orderItemId);
    return { id: l.id, bin: l.storageLocationCode, name: it?.name ?? '', sku: it?.sku ?? '', option: it?.variantOptions ? Object.values(it.variantOptions as Record<string, string>).join(' / ') : null, quantity: l.quantity, picked: l.pickedQty, remaining: l.quantity - l.pickedQty };
  }),
  complete: p.pickLines.length > 0 && p.pickLines.every((l) => l.pickedQty === l.quantity),
});

r.get('/parcels/:id', portal, validate(z.object({ id: z.string().min(5).max(40) }), 'params'), asyncHandler(async (req, res) => {
  const p = await ownParcel(req, String(req.params.id));
  const events = await prisma.shipmentEvent.findMany({ where: { vendorOrderId: p.id }, orderBy: { createdAt: 'asc' } });
  res.json({ ...pickView(p), shipments: p.shipments.map((s) => ({ id: s.id, kind: s.kind, status: s.status, providerOrderId: s.providerOrderId, from: s.fromLabel, to: s.toLabel, attempt: s.attempt })), events: events.map((e) => ({ at: e.createdAt.toISOString(), type: e.type, message: e.message, source: e.source, visible: e.visible })) });
}));

r.get('/parcels/:id/pick-list', fulfil, validate(z.object({ id: z.string().min(5).max(40) }), 'params'), asyncHandler(async (req, res) => {
  res.json(pickView(await ownParcel(req, String(req.params.id))));
}));

/** Starts picking: builds the pick list from the stock reserved for the parcel (one line per bin), sorted by bin. */
r.post('/parcels/:id/start-pick', fulfil, validate(z.object({ id: z.string().min(5).max(40) }), 'params'), asyncHandler(async (req, res) => {
  const p0 = await ownParcel(req, String(req.params.id));
  const after: After = [];
  if (p0.status === 'PAYMENT_CONFIRMED') {
    await prisma.$transaction(async (tx) => {
      const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: p0.id } });
      const reservations = await tx.stockReservation.findMany({ where: { vendorOrderId: p0.id, status: { in: ['ACTIVE', 'COMMITTED'] }, inventoryId: { not: null } }, include: { inventory: { include: { storageLocation: true } }, orderItem: true } });
      if (!reservations.length) throw conflict('There is no reserved stock for this parcel. Ask an administrator.');
      await advance(tx, sub, 'PICKING', actorOf(req), { type: 'PICK_STARTED', message: 'Your parcel is being picked in our warehouse.', location: p0.warehouse?.name, source: 'STAFF' });
      await tx.vendorOrder.update({ where: { id: p0.id }, data: { pickStartedAt: new Date(), pickedById: req.user!.id } });
      for (const res of reservations) {
        await tx.pickLine.create({ data: { vendorOrderId: p0.id, orderItemId: res.orderItemId, productId: res.productId, variantId: res.orderItem.variantId, inventoryId: res.inventoryId, storageLocationCode: res.inventory?.storageLocation?.code ?? null, quantity: res.quantity } });
      }
    });
    after.push(() => notifyParcel(p0.id, 'Your parcel is being picked in our warehouse.'));
  } else if (p0.status !== 'PICKING') {
    throw conflict(`This parcel is “${STATUS_LABEL[p0.status]}”, so picking cannot start.`);
  }
  await runAfter(after);
  res.json(pickView(await ownParcel(req, p0.id)));
}));

const scanBody = z.object({ code: z.string().trim().min(1, 'Scan or type a barcode.').max(60), quantity: z.number().int().min(1).max(1000).default(1) });

/** One scan at the shelf: counts the unit as picked. Scanning something that is not on the list, or too many, is refused. */
r.post('/parcels/:id/pick-scan', fulfil, validate(z.object({ id: z.string().min(5).max(40) }), 'params'), validate(scanBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof scanBody>;
  const p = await ownParcel(req, String(req.params.id));
  if (p.status !== 'PICKING') throw conflict('This parcel is not being picked.');
  const open = p.pickLines.filter((l) => l.pickedQty < l.quantity);
  let line;
  try {
    line = await resolveScan(b.code, open.map((l) => ({ productId: l.productId, variantId: l.variantId, line: l })));
  } catch (err) {
    // Say "already picked" when the code matches a finished line.
    const all = await resolveScan(b.code, p.pickLines.map((l) => ({ productId: l.productId, variantId: l.variantId, line: l }))).catch(() => null);
    if (all) throw conflict('Everything of this item has already been picked.');
    throw err;
  }
  if (b.quantity > line.line.quantity - line.line.pickedQty) throw unprocessable(`Only ${line.line.quantity - line.line.pickedQty} more of this item are needed.`);
  const { count } = await prisma.pickLine.updateMany({ where: { id: line.line.id, pickedQty: line.line.pickedQty }, data: { pickedQty: { increment: b.quantity } } });
  if (count !== 1) throw conflict('Someone else just scanned this item. Try again.');
  res.json(pickView(await ownParcel(req, p.id)));
}));

const packBody = z.object({ weightKg: z.number().positive('Enter the packed weight.').max(1000), packageCount: z.number().int().min(1).max(50).default(1) });

/**
 * Packing confirmation. Everything must be picked. The packed weight is checked against the Retail Point limit
 * (Settings) when the customer chose a Retail Point. Stock leaves the shelf here (ledger "pick") and the
 * parcel becomes "Packed".
 */
r.post('/parcels/:id/pack', fulfil, validate(z.object({ id: z.string().min(5).max(40) }), 'params'), validate(packBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof packBody>;
  const p = await ownParcel(req, String(req.params.id));
  if (p.status !== 'PICKING') throw conflict('This parcel is not being picked.');
  if (!p.pickLines.length || p.pickLines.some((l) => l.pickedQty < l.quantity)) throw conflict('Pick every item before you pack the parcel.');
  if (p.order.deliveryMethod === 'RETAIL_POINT') {
    const max = Number((await getSettings(['retail_point.max_parcel_kg']))['retail_point.max_parcel_kg'] ?? 20);
    if (b.weightKg > max) {
      await prisma.shipmentEvent.create({ data: { vendorOrderId: p.id, type: 'PACK_WEIGHT_BLOCKED', message: `Packed weight ${b.weightKg} kg is over the Retail Point limit of ${max} kg.`, source: 'STAFF', visible: false, actorId: req.user!.id, actorRole: 'WAREHOUSE' } });
      throw unprocessable(`This parcel weighs ${b.weightKg} kg, which is over the Retail Point limit of ${max} kg. Ask an administrator to change how it is delivered.`, { fields: { weightKg: `Over the ${max} kg limit.` } });
    }
  }
  const after: After = [];
  await prisma.$transaction(async (tx) => {
    const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: p.id } });
    const actor = actorOf(req);
    for (const l of p.pickLines) {
      await moveStock(tx, { warehouseId: p.warehouseId!, productId: l.productId, variantId: l.variantId, inventoryId: l.inventoryId, delta: -l.quantity, type: 'pick', consumeReserved: true, reference: p.subOrderNumber, reason: 'Picked for order', actor });
    }
    // The reserved units are now physically gone: close the reservations without putting stock back.
    await tx.stockReservation.updateMany({ where: { vendorOrderId: p.id, status: { in: ['ACTIVE', 'COMMITTED'] } }, data: { status: 'RELEASED', releasedAt: new Date(), releaseReason: 'picked' } });
    await advance(tx, sub, 'PACKED', actor, { type: 'PACKED', message: 'Your parcel has been packed.', location: p.warehouse?.name, source: 'STAFF' });
    await tx.vendorOrder.update({ where: { id: p.id }, data: { packedAt: new Date(), packedWeightKg: b.weightKg, packageCount: b.packageCount, packedById: req.user!.id } });
  });
  after.push(() => notifyParcel(p.id, 'Your parcel has been packed and will be handed to the courier soon.'));
  await runAfter(after);
  res.json(pickView(await ownParcel(req, p.id)));
}));

const dispatchBody = z.object({ driverId: z.string().uuid().optional() });

/**
 * Dispatch creates the shipment. Home delivery: a delivery task from the warehouse to the customer.
 * Retail Point: the parcel joins the open manifest to the distribution centre and a line-haul task is created.
 */
r.post('/parcels/:id/dispatch', fulfil, validate(z.object({ id: z.string().min(5).max(40) }), 'params'), validate(dispatchBody), asyncHandler(async (req, res) => {
  const p = await ownParcel(req, String(req.params.id));
  if (p.status !== 'PACKED') throw conflict(`This parcel is “${STATUS_LABEL[p.status]}”. Only a packed parcel can be dispatched.`);
  if (p.shipments.some((s) => !['CANCELLED', 'FAILED'].includes(s.status))) throw conflict('A shipment already exists for this parcel.');
  const after: After = [];
  const out = await prisma.$transaction(async (tx) => {
    const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: p.id } });
    const actor = actorOf(req);
    const wh = p.warehouse!;
    await tx.vendorOrder.update({ where: { id: p.id }, data: { dispatchedAt: new Date() } });
    if (p.order.deliveryMethod === 'RETAIL_POINT' && p.order.retailPoint) {
      const dc = await dcFor(tx, { provinceId: p.order.retailPoint.provinceId, warehouseId: wh.id });
      if (!dc) throw conflict('No distribution centre is set up yet. Ask an administrator.');
      const m = await openManifest(tx, 'WAREHOUSE_TO_DC', { fromWarehouseId: wh.id, toDcId: dc.id }, req.user!.id);
      const sh = await createShipment(tx, { vendorOrderId: p.id, kind: 'WAREHOUSE_TO_DC', fromLabel: wh.name, toLabel: dc.name, fromWarehouseId: wh.id, toDcId: dc.id, manifestId: m.id, driverId: req.body.driverId });
      await tx.manifestParcel.create({ data: { manifestId: m.id, vendorOrderId: p.id } });
      await advance(tx, sub, 'DISPATCHED_TO_DC', actor, { type: 'DISPATCHED_TO_DC', message: `Dispatched to ${dc.name}.`, location: wh.name, shipmentId: sh.id, source: 'STAFF' });
      after.push(async () => { await sendToProvider(sh.id); });
      after.push(() => notifyParcel(p.id, `Your parcel has left ${wh.name} and is on its way to the distribution centre.`));
      return { shipmentId: sh.id, manifest: m.reference, next: 'DC' as const };
    }
    const a = (p.order.shippingAddress ?? {}) as { city?: string };
    const sh = await createShipment(tx, { vendorOrderId: p.id, kind: 'HOME_DELIVERY', fromLabel: wh.name, toLabel: 'Customer address', fromWarehouseId: wh.id, driverId: req.body.driverId });
    // The parcel leaves "Packed" now: it is ready and waiting for the courier to collect it.
    await advance(tx, sub, 'READY_FOR_COURIER_COLLECTION', actor, { type: 'DISPATCHED', message: `Ready for the courier${a.city ? ` (delivery to ${a.city})` : ''}.`, location: wh.name, shipmentId: sh.id, source: 'STAFF' });
    after.push(async () => { await sendToProvider(sh.id); });
    return { shipmentId: sh.id, manifest: null, next: 'HOME' as const };
  });
  await runAfter(after);
  const fresh = await ownParcel(req, p.id);
  res.status(201).json({ ...out, parcel: parcelView(fresh) });
}));

// ───────────────────────────── manifests leaving the warehouse

r.get('/manifests', portal, validate(z.object({ status: z.enum(['OPEN', 'DISPATCHED', 'COMPLETED', 'COMPLETED_WITH_DISCREPANCIES']).optional() }), 'query'), asyncHandler(async (req, res) => {
  const scope = await scopeFor(req);
  needWarehouseAssignment(scope);
  const q = req.query as { status?: 'OPEN' | 'DISPATCHED' | 'COMPLETED' | 'COMPLETED_WITH_DISCREPANCIES' };
  const rows = await prisma.manifest.findMany({ where: { kind: 'WAREHOUSE_TO_DC', fromWarehouseId: scope.all ? { not: null } : warehouseFilter(scope), ...(q.status ? { status: q.status } : {}) }, include: { parcels: { include: { vendorOrder: { select: { trackingNumber: true, status: true } } } }, toDc: { select: { code: true, name: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
  res.json({ items: rows.map((m) => ({ id: m.id, reference: m.reference, status: m.status, toDc: m.toDc, createdAt: m.createdAt.toISOString(), dispatchedAt: m.dispatchedAt?.toISOString() ?? null, parcels: m.parcels.map((x) => ({ trackingNumber: x.vendorOrder.trackingNumber, status: x.vendorOrder.status, received: !!x.receivedAt })) })) });
}));

/** Seals the manifest: the load is closed and on its way to the distribution centre, which checks it against this list. */
r.post('/manifests/:id/seal', fulfil, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const m = await prisma.manifest.findFirst({ where: { id: String(req.params.id), kind: 'WAREHOUSE_TO_DC' }, include: { parcels: true } });
  if (!m) throw notFound('Manifest');
  requireWarehouse(await scopeFor(req), m.fromWarehouseId, 'Manifest');
  if (!m.parcels.length) throw conflict('This manifest has no parcels.');
  const { count } = await prisma.manifest.updateMany({ where: { id: m.id, status: 'OPEN' }, data: { status: 'DISPATCHED', dispatchedAt: new Date() } });
  if (count !== 1) throw conflict('This manifest has already been sealed.');
  res.json({ id: m.id, reference: m.reference, status: 'DISPATCHED', parcels: m.parcels.length });
}));

void itemBrief;
