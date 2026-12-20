import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors';
import { actorFrom, type Actor } from '../commerce/common';
import { STATUS_LABEL, labelFor } from '../commerce/status';
import { advance, findParcel, notifyParcel, runAfter, type After } from './parcel';
import { inDc, needDcAssignment, requireDc, scopeFor, type Scope } from './scope';
import { createShipment, sendToProvider } from './shipments';
import { openManifest } from './network';
import { returnInclude, returnView } from './returns';

/** Distribution centre: incoming scan, sorting, allocation to Retail Point routes, manifests, discrepancies and simple performance figures. */
export const dcRoutes = secureRouter('/dc');
const r = dcRoutes;
const portal = perm('dc.portal', 'logistics.manage');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });
const actorOf = (req: Parameters<typeof actorFrom>[0]): Actor => actorFrom(req, 'DC');

async function dcIdsFor(scope: Scope, requested?: string) {
  needDcAssignment(scope);
  if (requested) {
    requireDc(scope, requested, 'Distribution centre');
    return [requested];
  }
  return scope.all ? (await prisma.distributionCentre.findMany({ select: { id: true } })).map((d) => d.id) : scope.dcIds;
}

r.get('/me', portal, asyncHandler(async (req, res) => {
  const scope = await scopeFor(req);
  const ids = await dcIdsFor(scope);
  const [dcs, incoming, atDc, openManifests, discrepancies] = await Promise.all([
    prisma.distributionCentre.findMany({ where: { id: { in: ids } }, include: { province: true }, orderBy: { code: 'asc' } }),
    prisma.vendorOrder.count({ where: { status: { in: ['DISPATCHED_TO_DC', 'COLLECTED_FROM_VENDOR'] }, shipments: { some: { toDcId: { in: ids }, status: { notIn: ['CANCELLED', 'FAILED'] } } } } }),
    prisma.vendorOrder.count({ where: { status: 'RECEIVED_AT_DC', shipments: { some: { toDcId: { in: ids } } } } }),
    prisma.manifest.count({ where: { kind: 'DC_TO_RETAIL_POINT', status: 'OPEN', fromDcId: { in: ids } } }),
    prisma.manifestDiscrepancy.count({ where: { atType: 'DC', atId: { in: ids }, resolved: false } }),
  ]);
  res.json({ dcs: dcs.map((d) => ({ id: d.id, code: d.code, name: d.name, city: d.city, province: d.province.name })), queues: { incoming, atDc, openManifests, openDiscrepancies: discrepancies } });
}));

const parcelInclude = { order: { select: { orderNumber: true, deliveryMethod: true, retailPoint: { select: { id: true, code: true, name: true, city: true } } } }, shipments: { orderBy: { createdAt: 'desc' as const } }, manifestParcels: { include: { manifest: { select: { id: true, reference: true, kind: true, status: true } } } } } satisfies Prisma.VendorOrderInclude;
type ParcelFull = Prisma.VendorOrderGetPayload<{ include: typeof parcelInclude }>;

const parcelView = (p: ParcelFull) => ({
  id: p.id, trackingNumber: p.trackingNumber, subOrderNumber: p.subOrderNumber, orderNumber: p.order.orderNumber, status: p.status, statusLabel: labelFor(p.status, p.fulfilment, 'staff'),
  weightKg: Number(p.packedWeightKg ?? p.weightKg), retailPoint: p.order.retailPoint, deliveryMethod: p.order.deliveryMethod,
  allocatedTo: p.manifestParcels.filter((m) => m.manifest.kind === 'DC_TO_RETAIL_POINT').map((m) => ({ manifestId: m.manifest.id, reference: m.manifest.reference, status: m.manifest.status }))[0] ?? null,
  arrivedAt: p.shipments.find((s) => s.toDcId && s.deliveredAt)?.deliveredAt?.toISOString() ?? null,
});

r.get('/parcels', portal, validate(z.object({ view: z.enum(['incoming', 'at_dc', 'to_sort', 'sorted']).default('incoming'), dcId: z.string().uuid().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { view: string; dcId?: string; page: number; pageSize: number };
  const ids = await dcIdsFor(await scopeFor(req), q.dcId);
  const toDc: Prisma.ShipmentListRelationFilter = { some: { toDcId: { in: ids }, status: { notIn: ['CANCELLED', 'FAILED'] } } };
  const where: Prisma.VendorOrderWhereInput = q.view === 'incoming'
    ? { status: { in: ['DISPATCHED_TO_DC', 'COLLECTED_FROM_VENDOR'] }, shipments: toDc }
    : q.view === 'sorted'
      ? { status: 'RECEIVED_AT_DC', shipments: toDc, manifestParcels: { some: { manifest: { kind: 'DC_TO_RETAIL_POINT', status: 'OPEN' } } } }
      : q.view === 'to_sort'
        ? { status: 'RECEIVED_AT_DC', shipments: toDc, manifestParcels: { none: { manifest: { kind: 'DC_TO_RETAIL_POINT' } } } }
        : { status: 'RECEIVED_AT_DC', shipments: toDc };
  const [total, rows] = await Promise.all([prisma.vendorOrder.count({ where }), prisma.vendorOrder.findMany({ where, include: parcelInclude, orderBy: { updatedAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(parcelView), total, q.page, q.pageSize));
}));

/** Read-only: returns and refund status of parcels that came through this distribution centre. A DC cannot change a return. */
r.get('/returns', portal, validate(z.object({ dcId: z.string().uuid().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { dcId?: string; page: number; pageSize: number };
  const ids = await dcIdsFor(await scopeFor(req), q.dcId);
  const where: Prisma.ReturnRequestWhereInput = { vendorOrder: { shipments: { some: { toDcId: { in: ids } } } } };
  const [total, rows] = await Promise.all([prisma.returnRequest.count({ where }), prisma.returnRequest.findMany({ where, include: returnInclude, orderBy: { requestedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(returnView), total, q.page, q.pageSize));
}));

async function logDiscrepancy(dcId: string, kind: 'MISSING' | 'EXTRA' | 'DAMAGED', trackingNumber: string, note: string, vendorOrderId: string | null, manifestId: string | null, userId: string | null) {
  return prisma.manifestDiscrepancy.create({ data: { atType: 'DC', atId: dcId, kind, trackingNumber, note, vendorOrderId, manifestId, createdById: userId } });
}

const scanBody = z.object({ trackingNumber: z.string().trim().min(5).max(40), dcId: z.string().uuid().optional(), damaged: z.boolean().optional(), note: z.string().trim().max(300).optional() });

/**
 * Incoming scan: the parcel is checked in. A parcel that is not expected at this centre is logged as an
 * "extra" discrepancy and is not checked in; one reported damaged is logged and still checked in.
 */
r.post('/scan-in', portal, validate(scanBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof scanBody>;
  const scope = await scopeFor(req);
  const ids = await dcIdsFor(scope, b.dcId);
  const sub = await findParcel(b.trackingNumber);
  if (!sub) throw notFound('Parcel');
  const shipment = await prisma.shipment.findFirst({ where: { vendorOrderId: sub.id, toDcId: { not: null }, status: { notIn: ['CANCELLED'] } }, orderBy: { createdAt: 'desc' } });
  if (!shipment || !shipment.toDcId || !ids.includes(shipment.toDcId)) {
    const dcId = ids[0];
    const d = await logDiscrepancy(dcId, 'EXTRA', sub.trackingNumber, 'Scanned at a distribution centre where it was not expected.', sub.id, null, req.user!.id);
    throw new AppError(409, 'This parcel was not expected at this distribution centre. It has been logged as an extra parcel.', 'unexpected_parcel', { discrepancyId: d.id });
  }
  if (sub.status === 'RECEIVED_AT_DC') throw conflict('This parcel has already been scanned in.');
  if (!['DISPATCHED_TO_DC', 'COLLECTED_FROM_VENDOR'].includes(sub.status)) throw conflict(`This parcel is “${STATUS_LABEL[sub.status]}”, so it cannot be scanned in here.`);
  const dc = await prisma.distributionCentre.findUniqueOrThrow({ where: { id: shipment.toDcId } });
  const after: After = [];
  await prisma.$transaction(async (tx) => {
    const actor = actorOf(req);
    await advance(tx, sub, 'RECEIVED_AT_DC', actor, { type: 'DC_SCAN_IN', message: `Arrived at ${dc.name}.`, location: dc.name, shipmentId: shipment.id, source: 'SCAN' });
    await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'ARRIVED', deliveredAt: new Date() } });
    if (shipment.manifestId) await tx.manifestParcel.updateMany({ where: { manifestId: shipment.manifestId, vendorOrderId: sub.id }, data: { receivedAt: new Date() } });
    if (b.damaged) await tx.manifestDiscrepancy.create({ data: { atType: 'DC', atId: dc.id, kind: 'DAMAGED', trackingNumber: sub.trackingNumber, note: b.note ?? 'Reported damaged at scan-in.', vendorOrderId: sub.id, manifestId: shipment.manifestId, createdById: req.user!.id } });
    // When the last parcel on the manifest is scanned in, the manifest closes by itself.
    if (shipment.manifestId) {
      const man = await tx.manifest.findUnique({ where: { id: shipment.manifestId }, include: { parcels: { select: { receivedAt: true } } } });
      if (man && ['OPEN', 'DISPATCHED'].includes(man.status) && man.parcels.length > 0 && man.parcels.every((x) => x.receivedAt)) {
        const issues = await tx.manifestDiscrepancy.count({ where: { manifestId: man.id, resolved: false } });
        await tx.manifest.update({ where: { id: man.id }, data: { status: issues ? 'COMPLETED_WITH_DISCREPANCIES' : 'COMPLETED', completedAt: new Date(), dispatchedAt: man.dispatchedAt ?? new Date() } });
      }
    }
  });
  after.push(() => notifyParcel(sub.id, `Your parcel arrived at ${dc.name}.`));
  await runAfter(after);
  const fresh = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: sub.id }, include: parcelInclude });
  res.json({ parcel: parcelView(fresh), suggestedAllocation: sub.order.retailPoint ? { retailPointId: sub.order.retailPoint.id, name: sub.order.retailPoint.name } : null, damaged: !!b.damaged });
}));

const allocateBody = z.object({ retailPointId: z.string().uuid().optional(), routeName: z.string().trim().max(60).optional() });

/** Sorting: puts a checked-in parcel on the open manifest for its Retail Point (route). */
r.post('/parcels/:id/allocate', portal, validate(idParam, 'params'), validate(allocateBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof allocateBody>;
  const sub = await prisma.vendorOrder.findUnique({ where: { id: String(req.params.id) }, include: parcelInclude });
  if (!sub) throw notFound('Parcel');
  const scope = await scopeFor(req);
  const arrival = sub.shipments.find((s) => s.toDcId && s.status === 'ARRIVED');
  requireDc(scope, arrival?.toDcId, 'Parcel');
  if (sub.status !== 'RECEIVED_AT_DC') throw conflict('Scan the parcel in before you sort it.');
  if (sub.order.deliveryMethod !== 'RETAIL_POINT' || !sub.order.retailPoint) throw conflict('This parcel is for home delivery, not a Retail Point.');
  if (b.retailPointId && b.retailPointId !== sub.order.retailPoint.id) throw unprocessable(`The customer chose ${sub.order.retailPoint.name}. A parcel can only go there.`);
  if (sub.manifestParcels.some((m) => m.manifest.kind === 'DC_TO_RETAIL_POINT' && m.manifest.status === 'OPEN')) throw conflict('This parcel is already on a manifest.');
  const after: After = [];
  const m = await prisma.$transaction(async (tx) => {
    const man = await openManifest(tx, 'DC_TO_RETAIL_POINT', { fromDcId: arrival!.toDcId, toRetailPointId: sub.order.retailPoint!.id, routeName: b.routeName ?? sub.order.retailPoint!.city }, req.user!.id);
    await tx.manifestParcel.create({ data: { manifestId: man.id, vendorOrderId: sub.id } });
    await tx.shipmentEvent.create({ data: { vendorOrderId: sub.id, type: 'SORTED', message: `Sorted for ${sub.order.retailPoint!.name}.`, location: null, source: 'SCAN', actorId: req.user!.id, actorRole: 'DC' } });
    return man;
  });
  await runAfter(after);
  res.status(201).json({ manifestId: m.id, reference: m.reference, routeName: m.routeName });
}));

// ───────────────────────────── manifests

const manifestInclude = { parcels: { include: { vendorOrder: { select: { id: true, trackingNumber: true, status: true } } } }, toRetailPoint: { select: { id: true, code: true, name: true } }, toDc: { select: { id: true, code: true, name: true } }, fromDc: { select: { id: true, code: true, name: true } } } satisfies Prisma.ManifestInclude;
type ManifestFull = Prisma.ManifestGetPayload<{ include: typeof manifestInclude }>;
export const manifestView = (m: ManifestFull) => ({
  id: m.id, reference: m.reference, kind: m.kind, status: m.status, routeName: m.routeName, from: m.fromDc ?? null, toDc: m.toDc ?? null, toRetailPoint: m.toRetailPoint ?? null,
  createdAt: m.createdAt.toISOString(), dispatchedAt: m.dispatchedAt?.toISOString() ?? null, completedAt: m.completedAt?.toISOString() ?? null,
  parcels: m.parcels.map((x) => ({ vendorOrderId: x.vendorOrderId, trackingNumber: x.vendorOrder.trackingNumber, status: x.vendorOrder.status, received: !!x.receivedAt })),
});

r.get('/manifests', portal, validate(z.object({ kind: z.enum(['WAREHOUSE_TO_DC', 'DC_TO_RETAIL_POINT']).optional(), status: z.enum(['OPEN', 'DISPATCHED', 'COMPLETED', 'COMPLETED_WITH_DISCREPANCIES']).optional() }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as { kind?: 'WAREHOUSE_TO_DC' | 'DC_TO_RETAIL_POINT'; status?: 'OPEN' | 'DISPATCHED' | 'COMPLETED' | 'COMPLETED_WITH_DISCREPANCIES' };
  const ids = await dcIdsFor(await scopeFor(req));
  const rows = await prisma.manifest.findMany({ where: { OR: [{ fromDcId: { in: ids } }, { toDcId: { in: ids } }], ...(q.kind ? { kind: q.kind } : {}), ...(q.status ? { status: q.status } : {}) }, include: manifestInclude, orderBy: { createdAt: 'desc' }, take: 100 });
  res.json({ items: rows.map(manifestView) });
}));

async function ownManifest(req: Parameters<typeof scopeFor>[0], id: string) {
  const m = await prisma.manifest.findUnique({ where: { id }, include: manifestInclude });
  if (!m) throw notFound('Manifest');
  const scope = await scopeFor(req);
  if (!inDc(scope, m.fromDcId) && !inDc(scope, m.toDcId)) throw notFound('Manifest');
  return m;
}

r.get('/manifests/:id', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  res.json(manifestView(await ownManifest(req, String(req.params.id))));
}));

/** Sends the manifest to its Retail Point: every parcel becomes "Dispatched to Retail Point" and gets a delivery task. */
r.post('/manifests/:id/dispatch', portal, validate(idParam, 'params'), validate(z.object({ driverId: z.string().uuid().optional() })), asyncHandler(async (req, res) => {
  const m = await ownManifest(req, String(req.params.id));
  if (m.kind !== 'DC_TO_RETAIL_POINT' || !m.toRetailPoint || !m.fromDcId) throw conflict('Only a manifest to a Retail Point can be dispatched here.');
  if (m.status !== 'OPEN') throw conflict('This manifest has already been dispatched.');
  if (!m.parcels.length) throw conflict('This manifest has no parcels.');
  const dc = await prisma.distributionCentre.findUniqueOrThrow({ where: { id: m.fromDcId } });
  const rp = await prisma.retailPoint.findUniqueOrThrow({ where: { id: m.toRetailPoint.id } });
  const after: After = [];
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.manifest.updateMany({ where: { id: m.id, status: 'OPEN' }, data: { status: 'DISPATCHED', dispatchedAt: new Date(), driverId: req.body.driverId ?? null } });
    if (count !== 1) throw conflict('This manifest has already been dispatched.');
    const actor = actorOf(req);
    for (const p of m.parcels) {
      const sub = await tx.vendorOrder.findUniqueOrThrow({ where: { id: p.vendorOrderId } });
      const sh = await createShipment(tx, { vendorOrderId: sub.id, kind: 'DC_TO_RETAIL_POINT', fromLabel: dc.name, toLabel: rp.name, fromDcId: dc.id, toRetailPointId: rp.id, manifestId: m.id, driverId: req.body.driverId });
      await advance(tx, sub, 'DISPATCHED_TO_RETAIL_POINT', actor, { type: 'DISPATCHED_TO_RETAIL_POINT', message: `Dispatched to ${rp.name}.`, location: dc.name, shipmentId: sh.id, source: 'SCAN' });
      await tx.retailPointParcel.upsert({ where: { vendorOrderId: sub.id }, update: { retailPointId: rp.id, status: 'EXPECTED' }, create: { vendorOrderId: sub.id, retailPointId: rp.id } });
      after.push(async () => { await sendToProvider(sh.id); });
      after.push(() => notifyParcel(sub.id, `Your parcel is on its way to ${rp.name}.`));
    }
  });
  await runAfter(after);
  res.json(manifestView(await ownManifest(req, m.id)));
}));

/** Closes an incoming manifest: every parcel on it that was not scanned in becomes a "missing" discrepancy. */
r.post('/manifests/:id/complete', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const m = await ownManifest(req, String(req.params.id));
  if (m.kind !== 'WAREHOUSE_TO_DC' || !m.toDcId) throw conflict('Only an incoming manifest can be closed here.');
  if (!inDc(await scopeFor(req), m.toDcId)) throw notFound('Manifest');
  if (!['OPEN', 'DISPATCHED'].includes(m.status)) throw conflict('This manifest is already closed.');
  const missing = m.parcels.filter((p) => !p.receivedAt);
  await prisma.$transaction(async (tx) => {
    for (const p of missing) await tx.manifestDiscrepancy.create({ data: { atType: 'DC', atId: m.toDcId!, kind: 'MISSING', trackingNumber: p.vendorOrder.trackingNumber, note: `Not received with manifest ${m.reference}.`, vendorOrderId: p.vendorOrderId, manifestId: m.id, createdById: req.user!.id } });
    await tx.manifest.update({ where: { id: m.id }, data: { status: missing.length ? 'COMPLETED_WITH_DISCREPANCIES' : 'COMPLETED', completedAt: new Date() } });
  });
  res.json({ ...manifestView(await ownManifest(req, m.id)), missing: missing.map((p) => p.vendorOrder.trackingNumber) });
}));

// ───────────────────────────── discrepancies and performance

r.get('/discrepancies', portal, validate(z.object({ resolved: z.enum(['true', 'false']).optional() }), 'query'), asyncHandler(async (req, res) => {
  const ids = await dcIdsFor(await scopeFor(req));
  const q = req.query as { resolved?: string };
  const rows = await prisma.manifestDiscrepancy.findMany({ where: { atType: 'DC', atId: { in: ids }, ...(q.resolved ? { resolved: q.resolved === 'true' } : {}) }, orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ items: rows.map((d) => ({ id: d.id, kind: d.kind, trackingNumber: d.trackingNumber, note: d.note, resolved: d.resolved, resolutionNote: d.resolutionNote, createdAt: d.createdAt.toISOString(), resolvedAt: d.resolvedAt?.toISOString() ?? null })) });
}));

r.post('/discrepancies/:id/resolve', portal, validate(idParam, 'params'), validate(z.object({ note: z.string().trim().min(2, 'Say how it was resolved.').max(300) })), asyncHandler(async (req, res) => {
  const d = await prisma.manifestDiscrepancy.findFirst({ where: { id: String(req.params.id), atType: 'DC' } });
  if (!d) throw notFound('Discrepancy');
  requireDc(await scopeFor(req), d.atId, 'Discrepancy');
  const { count } = await prisma.manifestDiscrepancy.updateMany({ where: { id: d.id, resolved: false }, data: { resolved: true, resolutionNote: req.body.note, resolvedById: req.user!.id, resolvedAt: new Date() } });
  if (count !== 1) throw conflict('This discrepancy is already resolved.');
  res.json({ id: d.id, resolved: true });
}));

const perfQuery = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), dcId: z.string().uuid().optional() });

export async function dcPerformance(ids: string[], from?: string, to?: string) {
  const range = { ...(from ? { gte: new Date(`${from}T00:00:00.000+02:00`) } : {}), ...(to ? { lte: new Date(`${to}T23:59:59.999+02:00`) } : {}) };
  const hasRange = Object.keys(range).length > 0;
  const inbound = await prisma.shipment.findMany({ where: { toDcId: { in: ids }, status: 'ARRIVED', ...(hasRange ? { deliveredAt: range } : {}) }, select: { vendorOrderId: true, deliveredAt: true } });
  const outbound = await prisma.shipment.findMany({ where: { fromDcId: { in: ids }, kind: 'DC_TO_RETAIL_POINT', status: { not: 'CANCELLED' }, ...(hasRange ? { createdAt: range } : {}) }, select: { vendorOrderId: true, createdAt: true } });
  const dwell = inbound.flatMap((i) => { const o = outbound.find((x) => x.vendorOrderId === i.vendorOrderId); return o && i.deliveredAt ? [(o.createdAt.getTime() - i.deliveredAt.getTime()) / 3_600_000] : []; });
  const [inStock, sorted, openD, allD] = await Promise.all([
    prisma.vendorOrder.count({ where: { status: 'RECEIVED_AT_DC', shipments: { some: { toDcId: { in: ids } } } } }),
    prisma.shipmentEvent.count({ where: { type: 'SORTED', ...(hasRange ? { createdAt: range } : {}), vendorOrder: { shipments: { some: { toDcId: { in: ids } } } } } }),
    prisma.manifestDiscrepancy.count({ where: { atType: 'DC', atId: { in: ids }, resolved: false } }),
    prisma.manifestDiscrepancy.count({ where: { atType: 'DC', atId: { in: ids }, ...(hasRange ? { createdAt: range } : {}) } }),
  ]);
  return { received: inbound.length, sorted, dispatched: outbound.length, inStock, averageHoursAtDc: dwell.length ? Math.round((dwell.reduce((n, h) => n + h, 0) / dwell.length) * 10) / 10 : null, discrepancies: { total: allD, open: openD } };
}

r.get('/performance', portal, validate(perfQuery, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as z.infer<typeof perfQuery>;
  const ids = await dcIdsFor(await scopeFor(req), q.dcId);
  res.json(await dcPerformance(ids, q.from, q.to));
}));
