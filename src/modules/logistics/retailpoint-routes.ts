import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, num, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { AppError, conflict, notFound } from '../../lib/errors';
import { actorFrom, type Actor } from '../commerce/common';
import { STATUS_LABEL } from '../commerce/status';
import { advance, findParcel, notifyParcel, runAfter, type After } from './parcel';
import { inRetailPoint, needRetailPointAssignment, requireRetailPoint, scopeFor, type Scope } from './scope';
import { collectParcel, issueCode, markReady, returnUncollected, rpParcelFull, type RpParcelFull } from './retailpoint';
import { parseCode } from './collection-code';
import { collectionCodeLimiter } from '../../middleware/rate-limit';
import { manifestView } from './dc-routes';

/** Retail Point portal: receive parcels by scan, put them on the shelf, hand them over with the code, return what was not collected. */
export const retailPointRoutes = secureRouter('/retailpoint');
const r = retailPointRoutes;
const portal = perm('retailpoint.portal', 'logistics.manage');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });
const actorOf = (req: Parameters<typeof actorFrom>[0]): Actor => actorFrom(req, 'RETAIL_POINT');

async function rpIdsFor(scope: Scope, requested?: string) {
  needRetailPointAssignment(scope);
  if (requested) {
    requireRetailPoint(scope, requested, 'Retail Point');
    return [requested];
  }
  return scope.all ? (await prisma.retailPoint.findMany({ select: { id: true } })).map((x) => x.id) : scope.retailPointIds;
}

const view = (p: RpParcelFull, now = new Date()) => ({
  id: p.id, trackingNumber: p.vendorOrder.trackingNumber, subOrderNumber: p.vendorOrder.subOrderNumber, orderNumber: p.vendorOrder.order.orderNumber,
  customerName: `${p.vendorOrder.order.customer.user.firstName} ${p.vendorOrder.order.customer.user.lastName[0] ?? ''}.`.trim(),
  retailPoint: { id: p.retailPoint.id, code: p.retailPoint.code, name: p.retailPoint.name }, status: p.status, parcelStatus: p.vendorOrder.status, parcelStatusLabel: STATUS_LABEL[p.vendorOrder.status],
  weightKg: num(p.vendorOrder.packedWeightKg ?? p.vendorOrder.weightKg), receivedAt: p.receivedAt?.toISOString() ?? null, readyAt: p.readyAt?.toISOString() ?? null, holdUntil: p.holdUntil?.toISOString() ?? null,
  holdExpired: p.status === 'READY' && !!p.holdUntil && p.holdUntil <= now, locked: !!p.lockedUntil && p.lockedUntil > now, lockedUntil: p.lockedUntil && p.lockedUntil > now ? p.lockedUntil.toISOString() : null,
  remindersSent: p.remindersSent, collectedAt: p.collectedAt?.toISOString() ?? null, returnedAt: p.returnedAt?.toISOString() ?? null,
});

r.get('/me', portal, asyncHandler(async (req, res) => {
  const ids = await rpIdsFor(await scopeFor(req));
  const now = new Date();
  const [rps, expected, received, ready, overdue, discrepancies, returnsExpected] = await Promise.all([
    prisma.retailPoint.findMany({ where: { id: { in: ids } }, orderBy: { code: 'asc' } }),
    prisma.retailPointParcel.count({ where: { retailPointId: { in: ids }, status: 'EXPECTED' } }),
    prisma.retailPointParcel.count({ where: { retailPointId: { in: ids }, status: 'RECEIVED' } }),
    prisma.retailPointParcel.count({ where: { retailPointId: { in: ids }, status: 'READY' } }),
    prisma.retailPointParcel.count({ where: { retailPointId: { in: ids }, status: 'READY', holdUntil: { lte: now } } }),
    prisma.manifestDiscrepancy.count({ where: { atType: 'RETAIL_POINT', atId: { in: ids }, resolved: false } }),
    prisma.returnRequest.count({ where: { status: 'APPROVED', method: 'RETAIL_POINT_DROP_OFF', dropOffRetailPointId: { in: ids } } }),
  ]);
  res.json({ retailPoints: rps.map((x) => ({ id: x.id, code: x.code, name: x.name, city: x.city })), queues: { expected, received, ready, overdue, openDiscrepancies: discrepancies, returnDropOffsExpected: returnsExpected } });
}));

r.get('/parcels', portal, validate(z.object({ view: z.enum(['expected', 'received', 'ready', 'overdue', 'history']).default('ready'), retailPointId: z.string().uuid().optional(), q: z.string().trim().max(40).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { view: string; retailPointId?: string; q?: string; page: number; pageSize: number };
  const ids = await rpIdsFor(await scopeFor(req), q.retailPointId);
  const now = new Date();
  const status: Prisma.RetailPointParcelWhereInput =
    q.view === 'expected' ? { status: 'EXPECTED' } : q.view === 'received' ? { status: 'RECEIVED' } : q.view === 'ready' ? { status: 'READY' } : q.view === 'overdue' ? { status: 'READY', holdUntil: { lte: now } } : { status: { in: ['COLLECTED', 'RETURNED'] } };
  const where: Prisma.RetailPointParcelWhereInput = { retailPointId: { in: ids }, ...status, ...(q.q ? { vendorOrder: { OR: [{ trackingNumber: { contains: q.q.toUpperCase() } }, { subOrderNumber: { contains: q.q.toUpperCase() } }] } } : {}) };
  const [total, rows] = await Promise.all([prisma.retailPointParcel.count({ where }), prisma.retailPointParcel.findMany({ where, include: rpParcelFull, orderBy: { updatedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map((p) => view(p, now)), total, q.page, q.pageSize));
}));

async function ownRpParcel(req: Parameters<typeof scopeFor>[0], where: Prisma.RetailPointParcelWhereInput) {
  const p = await prisma.retailPointParcel.findFirst({ where, include: rpParcelFull });
  if (!p) throw notFound('Parcel');
  requireRetailPoint(await scopeFor(req), p.retailPointId, 'Parcel');
  return p;
}

async function logExtra(rpId: string, trackingNumber: string, vendorOrderId: string | null, userId: string) {
  return prisma.manifestDiscrepancy.create({ data: { atType: 'RETAIL_POINT', atId: rpId, kind: 'EXTRA', trackingNumber, note: 'Scanned at a Retail Point where it was not expected.', vendorOrderId, createdById: userId } });
}

const receiveBody = z.object({ trackingNumber: z.string().trim().min(5).max(40), retailPointId: z.string().uuid().optional(), markReady: z.boolean().default(false), damaged: z.boolean().optional(), note: z.string().trim().max(300).optional() });

/** Receiving scan. A parcel that was not sent to this Retail Point is logged as an extra and not received. */
r.post('/receive', portal, validate(receiveBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof receiveBody>;
  const scope = await scopeFor(req);
  const ids = await rpIdsFor(scope, b.retailPointId);
  const sub = await findParcel(b.trackingNumber);
  if (!sub) throw notFound('Parcel');
  const rpParcel = await prisma.retailPointParcel.findUnique({ where: { vendorOrderId: sub.id } });
  if (!rpParcel || !ids.includes(rpParcel.retailPointId)) {
    const d = await logExtra(ids[0], sub.trackingNumber, sub.id, req.user!.id);
    throw new AppError(409, 'This parcel was not sent to this Retail Point. It has been logged as an extra parcel.', 'unexpected_parcel', { discrepancyId: d.id });
  }
  if (rpParcel.status !== 'EXPECTED') throw conflict('This parcel has already been received.');
  if (sub.status !== 'DISPATCHED_TO_RETAIL_POINT') throw conflict(`This parcel is “${STATUS_LABEL[sub.status]}”, so it cannot be received.`);
  const after: After = [];
  await prisma.$transaction(async (tx) => {
    const actor = actorOf(req);
    const full = await tx.retailPointParcel.findUniqueOrThrow({ where: { id: rpParcel.id }, include: rpParcelFull });
    await tx.retailPointParcel.update({ where: { id: rpParcel.id }, data: { status: 'RECEIVED', receivedAt: new Date() } });
    await advance(tx, full.vendorOrder, 'RECEIVED_AT_RETAIL_POINT', actor, { type: 'RP_RECEIVED', message: `Arrived at ${full.retailPoint.name}.`, location: full.retailPoint.name, source: 'SCAN' });
    const shipment = await tx.shipment.findFirst({ where: { vendorOrderId: sub.id, toRetailPointId: rpParcel.retailPointId, status: { notIn: ['CANCELLED'] } }, orderBy: { createdAt: 'desc' } });
    if (shipment) {
      await tx.shipment.update({ where: { id: shipment.id }, data: { status: 'ARRIVED', deliveredAt: new Date() } });
      if (shipment.manifestId) await tx.manifestParcel.updateMany({ where: { manifestId: shipment.manifestId, vendorOrderId: sub.id }, data: { receivedAt: new Date() } });
    }
    if (b.damaged) await tx.manifestDiscrepancy.create({ data: { atType: 'RETAIL_POINT', atId: rpParcel.retailPointId, kind: 'DAMAGED', trackingNumber: sub.trackingNumber, note: b.note ?? 'Reported damaged on arrival.', vendorOrderId: sub.id, createdById: req.user!.id } });
    if (b.markReady) {
      const fresh = await tx.retailPointParcel.findUniqueOrThrow({ where: { id: rpParcel.id }, include: rpParcelFull });
      await markReady(tx, fresh, actor, after);
    }
  });
  await runAfter(after);
  res.json(view(await ownRpParcel(req, { id: rpParcel.id })));
}));

/** Puts a received parcel on the shelf: starts the holding time and sends the customer the one-time code. */
r.post('/parcels/:id/ready', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const p = await ownRpParcel(req, { id: String(req.params.id) });
  if (p.status !== 'RECEIVED') throw conflict('Receive the parcel first.');
  const after: After = [];
  await prisma.$transaction((tx) => markReady(tx, p, actorOf(req), after));
  await runAfter(after);
  res.json(view(await ownRpParcel(req, { id: p.id })));
}));

/** A new code for a parcel on the shelf (the customer lost it). The old code stops working. */
r.post('/parcels/:id/resend-code', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const p = await ownRpParcel(req, { id: String(req.params.id) });
  if (p.status !== 'READY') throw conflict('Only a parcel that is waiting for collection has a code.');
  if (p.holdUntil && p.holdUntil <= new Date()) throw conflict('The holding time is over.');
  const after: After = [];
  await prisma.$transaction((tx) => issueCode(tx, p, after, 'resend'));
  await runAfter(after);
  res.json({ sent: true });
}));

const collectBody = z.object({ trackingNumber: z.string().trim().min(5).max(60).optional(), code: z.string().trim().min(4).max(80) });

/** Hand-over. `code` is the customer's 6-digit code, or the text of their QR code (then the tracking number is not needed). */
r.post('/collect', portal, collectionCodeLimiter, validate(collectBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof collectBody>;
  const parsed = parseCode(b.code);
  const tracking = (parsed.trackingNumber ?? b.trackingNumber)?.toUpperCase();
  if (!tracking) throw new AppError(422, 'Enter the tracking number, or scan the customer’s QR code.', 'validation_error', { fields: { trackingNumber: 'Required.' } });
  const sub = await findParcel(tracking);
  if (!sub) throw notFound('Parcel');
  const p = await ownRpParcel(req, { vendorOrderId: sub.id });
  await collectParcel(p, parsed.code, actorOf(req));
  res.json(view(await ownRpParcel(req, { id: p.id })));
}));

/** Outgoing return once the holding time has ended (fee recorded for the Retail Point). */
r.post('/parcels/:id/return', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const p = await ownRpParcel(req, { id: String(req.params.id) });
  const ret = await returnUncollected(p, actorOf(req));
  res.json({ ...view(await ownRpParcel(req, { id: p.id })), returnReference: ret.reference });
}));

// ───────────────────────────── incoming manifests, discrepancies, fees

r.get('/manifests', portal, asyncHandler(async (req, res) => {
  const ids = await rpIdsFor(await scopeFor(req));
  const rows = await prisma.manifest.findMany({ where: { kind: 'DC_TO_RETAIL_POINT', toRetailPointId: { in: ids }, status: { not: 'OPEN' } }, include: { parcels: { include: { vendorOrder: { select: { id: true, trackingNumber: true, status: true } } } }, toRetailPoint: { select: { id: true, code: true, name: true } }, toDc: { select: { id: true, code: true, name: true } }, fromDc: { select: { id: true, code: true, name: true } } }, orderBy: { createdAt: 'desc' }, take: 50 });
  res.json({ items: rows.map(manifestView) });
}));

/** Closes a delivery from the DC: every parcel on the manifest that was not received becomes a "missing" discrepancy. */
r.post('/manifests/:id/complete', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const m = await prisma.manifest.findFirst({ where: { id: String(req.params.id), kind: 'DC_TO_RETAIL_POINT' }, include: { parcels: { include: { vendorOrder: { select: { trackingNumber: true } } } } } });
  if (!m || !inRetailPoint(await scopeFor(req), m.toRetailPointId)) throw notFound('Manifest');
  if (m.status !== 'DISPATCHED') throw conflict('This manifest is not waiting to be closed.');
  const missing = m.parcels.filter((p) => !p.receivedAt);
  await prisma.$transaction(async (tx) => {
    for (const p of missing) await tx.manifestDiscrepancy.create({ data: { atType: 'RETAIL_POINT', atId: m.toRetailPointId!, kind: 'MISSING', trackingNumber: p.vendorOrder.trackingNumber, note: `Not received with manifest ${m.reference}.`, vendorOrderId: p.vendorOrderId, manifestId: m.id, createdById: req.user!.id } });
    await tx.manifest.update({ where: { id: m.id }, data: { status: missing.length ? 'COMPLETED_WITH_DISCREPANCIES' : 'COMPLETED', completedAt: new Date() } });
  });
  res.json({ reference: m.reference, status: missing.length ? 'COMPLETED_WITH_DISCREPANCIES' : 'COMPLETED', missing: missing.map((p) => p.vendorOrder.trackingNumber) });
}));

r.get('/discrepancies', portal, asyncHandler(async (req, res) => {
  const ids = await rpIdsFor(await scopeFor(req));
  const rows = await prisma.manifestDiscrepancy.findMany({ where: { atType: 'RETAIL_POINT', atId: { in: ids } }, orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ items: rows.map((d) => ({ id: d.id, kind: d.kind, trackingNumber: d.trackingNumber, note: d.note, resolved: d.resolved, resolutionNote: d.resolutionNote, createdAt: d.createdAt.toISOString() })) });
}));

r.post('/discrepancies/:id/resolve', portal, validate(idParam, 'params'), validate(z.object({ note: z.string().trim().min(2, 'Say how it was resolved.').max(300) })), asyncHandler(async (req, res) => {
  const d = await prisma.manifestDiscrepancy.findFirst({ where: { id: String(req.params.id), atType: 'RETAIL_POINT' } });
  if (!d) throw notFound('Discrepancy');
  requireRetailPoint(await scopeFor(req), d.atId, 'Discrepancy');
  const { count } = await prisma.manifestDiscrepancy.updateMany({ where: { id: d.id, resolved: false }, data: { resolved: true, resolutionNote: req.body.note, resolvedById: req.user!.id, resolvedAt: new Date() } });
  if (count !== 1) throw conflict('This discrepancy is already resolved.');
  res.json({ id: d.id, resolved: true });
}));

/** What the Retail Point has earned: one line per collection and per return, from the amounts in Settings. */
r.get('/fees', portal, validate(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), retailPointId: z.string().uuid().optional() }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as { from?: string; to?: string; retailPointId?: string };
  const ids = await rpIdsFor(await scopeFor(req), q.retailPointId);
  const rows = await prisma.retailPointFee.findMany({
    where: { retailPointId: { in: ids }, ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: new Date(`${q.from}T00:00:00.000+02:00`) } : {}), ...(q.to ? { lte: new Date(`${q.to}T23:59:59.999+02:00`) } : {}) } } : {}) },
    orderBy: { createdAt: 'desc' }, take: 500,
  });
  const sum = (t: 'COLLECTION' | 'RETURN') => rows.filter((x) => x.type === t).reduce((n, x) => n + Number(x.amount), 0);
  res.json({ items: rows.map((f) => ({ id: f.id, type: f.type, amount: Number(f.amount), vendorOrderId: f.vendorOrderId, returnRequestId: f.returnRequestId, at: f.createdAt.toISOString() })), totals: { collections: rows.filter((x) => x.type === 'COLLECTION').length, returns: rows.filter((x) => x.type === 'RETURN').length, collectionFees: sum('COLLECTION'), returnFees: sum('RETURN'), total: sum('COLLECTION') + sum('RETURN') } });
}));

void notifyParcel;
