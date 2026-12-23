import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { AppError, conflict, notFound } from '../../lib/errors';
import { env, isProduction } from '../../config/env';
import { storage } from '../../services/storage';
import { audit } from '../../services/audit';
import { adminRouter } from '../admin/router';
import { STATUS_LABEL } from '../commerce/status';
import { createVendorPickup } from './network';
import { provider } from './shipday';
import { sendToProvider } from './shipments';
import { advanceSimulated, failSimulated } from './provider-events';
import { dcPerformance } from './dc-routes';

/** Back-office logistics: every shipment, drivers, discrepancies, the Shipday log and the mock delivery simulator. */
const r = adminRouter;
const manage = perm('logistics.manage');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });

const shipmentInclude = { vendorOrder: { select: { id: true, trackingNumber: true, subOrderNumber: true, status: true, order: { select: { orderNumber: true } } } }, driver: { include: { user: { select: { firstName: true, lastName: true, email: true } } } } } satisfies Prisma.ShipmentInclude;
type ShipmentFull = Prisma.ShipmentGetPayload<{ include: typeof shipmentInclude }>;
const shipmentView = (s: ShipmentFull) => ({
  id: s.id, kind: s.kind, status: s.status, provider: s.provider, providerOrderId: s.providerOrderId, trackingUrl: s.trackingUrl, attempt: s.attempt, from: s.fromLabel, to: s.toLabel,
  trackingNumber: s.vendorOrder.trackingNumber, subOrderNumber: s.vendorOrder.subOrderNumber, orderNumber: s.vendorOrder.order.orderNumber, parcelStatus: s.vendorOrder.status, parcelStatusLabel: STATUS_LABEL[s.vendorOrder.status],
  driver: s.driver ? { id: s.driver.id, name: `${s.driver.user.firstName} ${s.driver.user.lastName}`, email: s.driver.user.email } : null, failureReason: s.failureReason,
  pickedUpAt: s.pickedUpAt?.toISOString() ?? null, deliveredAt: s.deliveredAt?.toISOString() ?? null, createdAt: s.createdAt.toISOString(), pod: s.podAt ? { name: s.podName, note: s.podNote, at: s.podAt.toISOString(), hasPhoto: !!s.podPhotoKey } : null,
});

r.get('/logistics/overview', manage, asyncHandler(async (_req, res) => {
  const [toPick, picking, packed, inTransit, atDc, atRp, failed, openShipments, unsent, discrepancies, returnsWaiting, failedWebhooks, byWarehouse] = await Promise.all([
    prisma.vendorOrder.count({ where: { fulfilment: 'WAREHOUSE', status: 'PAYMENT_CONFIRMED' } }),
    prisma.vendorOrder.count({ where: { status: 'PICKING' } }),
    prisma.vendorOrder.count({ where: { status: 'PACKED' } }),
    prisma.vendorOrder.count({ where: { status: { in: ['DISPATCHED_TO_DC', 'DISPATCHED_TO_RETAIL_POINT', 'OUT_FOR_DELIVERY', 'COLLECTED_FROM_VENDOR'] } } }),
    prisma.vendorOrder.count({ where: { status: 'RECEIVED_AT_DC' } }),
    prisma.retailPointParcel.count({ where: { status: { in: ['RECEIVED', 'READY'] } } }),
    prisma.vendorOrder.count({ where: { status: 'DELIVERY_FAILED' } }),
    prisma.shipment.count({ where: { status: { in: ['CREATED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] } } }),
    prisma.shipment.count({ where: { providerOrderId: null, status: { in: ['CREATED', 'ASSIGNED'] } } }),
    prisma.manifestDiscrepancy.count({ where: { resolved: false } }),
    prisma.returnRequest.count({ where: { status: 'REQUESTED' } }),
    prisma.shipmentWebhookEvent.count({ where: { outcome: { in: ['unknown_order', 'ignored'] }, receivedAt: { gt: new Date(Date.now() - 7 * 86_400_000) } } }),
    prisma.vendorOrder.groupBy({ by: ['warehouseId'], where: { fulfilment: 'WAREHOUSE', status: { in: ['PAYMENT_CONFIRMED', 'PICKING', 'PACKED'] } }, _count: true }),
  ]);
  res.json({
    parcels: { toPick, picking, packed, inTransit, atDc, atRetailPoint: atRp, deliveryFailed: failed },
    shipments: { open: openShipments, taskNotCreated: unsent },
    attention: { openDiscrepancies: discrepancies, returnsWaitingForDecision: returnsWaiting, webhookEventsIgnored7d: failedWebhooks },
    warehouseQueues: byWarehouse.map((w) => ({ warehouseId: w.warehouseId, parcels: w._count })),
    shipday: { mode: env.SHIPDAY_MODE, provider: provider().name, webhookConfigured: !!env.SHIPDAY_WEBHOOK_SECRET, simulator: !isProduction && env.SHIPDAY_MODE === 'mock' && env.SHIPDAY_SIMULATOR },
  });
}));

r.get('/logistics/shipments', manage, validate(z.object({ status: z.enum(['CREATED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED', 'FAILED', 'CANCELLED']).optional(), kind: z.enum(['VENDOR_PICKUP', 'WAREHOUSE_TO_DC', 'DC_TO_RETAIL_POINT', 'HOME_DELIVERY', 'CUSTOMER_RETURN', 'RETURN_TO_SENDER']).optional(), q: z.string().trim().max(40).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { status?: ShipmentFull['status']; kind?: ShipmentFull['kind']; q?: string; page: number; pageSize: number };
  const where: Prisma.ShipmentWhereInput = { ...(q.status ? { status: q.status } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.q ? { OR: [{ providerOrderId: { contains: q.q } }, { vendorOrder: { trackingNumber: { contains: q.q.toUpperCase() } } }, { vendorOrder: { subOrderNumber: { contains: q.q.toUpperCase() } } }] } : {}) };
  const [total, rows] = await Promise.all([prisma.shipment.count({ where }), prisma.shipment.findMany({ where, include: shipmentInclude, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(shipmentView), total, q.page, q.pageSize));
}));

r.get('/logistics/shipments/:id', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await prisma.shipment.findUnique({ where: { id: String(req.params.id) }, include: shipmentInclude });
  if (!s) throw notFound('Shipment');
  const events = await prisma.shipmentEvent.findMany({ where: { vendorOrderId: s.vendorOrderId }, orderBy: { createdAt: 'asc' } });
  const webhooks = s.providerOrderId ? await prisma.shipmentWebhookEvent.findMany({ where: { providerOrderId: s.providerOrderId }, orderBy: { receivedAt: 'asc' } }) : [];
  res.json({ ...shipmentView(s), events: events.map((e) => ({ at: e.createdAt.toISOString(), type: e.type, message: e.message, location: e.location, source: e.source, visible: e.visible, internal: e.internal })), webhookEvents: webhooks.map((w) => ({ at: w.receivedAt.toISOString(), event: w.event, outcome: w.outcome, detail: w.detail })) });
}));

r.get('/logistics/shipments/:id/pod-photo', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await prisma.shipment.findUnique({ where: { id: String(req.params.id) } });
  if (!s?.podPhotoKey) throw notFound('Photo');
  res.type(s.podPhotoKey.endsWith('.png') ? 'image/png' : 'image/jpeg').send(await storage.get(s.podPhotoKey));
}));

r.get('/logistics/drivers', manage, asyncHandler(async (_req, res) => {
  const rows = await prisma.deliveryPartner.findMany({ where: { active: true }, include: { user: { select: { firstName: true, lastName: true, email: true } } }, orderBy: { createdAt: 'asc' } });
  res.json({ items: rows.map((d) => ({ id: d.id, name: `${d.user.firstName} ${d.user.lastName}`, email: d.user.email, company: d.companyName, vehicle: d.vehicle })) });
}));

r.post('/logistics/shipments/:id/assign', manage, validate(idParam, 'params'), validate(z.object({ driverId: z.string().uuid() })), asyncHandler(async (req, res) => {
  const s = await prisma.shipment.findUnique({ where: { id: String(req.params.id) } });
  if (!s) throw notFound('Shipment');
  if (!['CREATED', 'ASSIGNED'].includes(s.status)) throw conflict('Only a task that has not been picked up can be given to another driver.');
  const d = await prisma.deliveryPartner.findFirst({ where: { id: req.body.driverId, active: true } });
  if (!d) throw notFound('Driver');
  await prisma.shipment.update({ where: { id: s.id }, data: { driverId: d.id, status: 'ASSIGNED' } });
  await audit(req, 'shipment.assign', 'shipment', s.id, { driverId: s.driverId }, { driverId: d.id });
  res.json(shipmentView(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, include: shipmentInclude })));
}));

/** Retries creating the delivery task (for example after Shipday was unreachable). */
r.post('/logistics/shipments/:id/send', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await prisma.shipment.findUnique({ where: { id: String(req.params.id) } });
  if (!s) throw notFound('Shipment');
  await sendToProvider(s.id);
  res.json(shipmentView(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, include: shipmentInclude })));
}));

r.post('/logistics/shipments/:id/cancel', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await prisma.shipment.findUnique({ where: { id: String(req.params.id) } });
  if (!s) throw notFound('Shipment');
  if (!['CREATED', 'ASSIGNED'].includes(s.status)) throw conflict('Only a task that has not been picked up can be cancelled.');
  if (s.providerOrderId) await provider().cancelTask(s.providerOrderId).catch(() => { throw new AppError(502, 'The courier could not cancel the task. Try again.', 'provider_error'); });
  await prisma.shipment.update({ where: { id: s.id }, data: { status: 'CANCELLED' } });
  await audit(req, 'shipment.cancel', 'shipment', s.id, { status: s.status }, { status: 'CANCELLED' });
  res.json(shipmentView(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, include: shipmentInclude })));
}));

/** Creates the pick-up task for a vendor parcel that is ready for the courier (done automatically; use this to repeat it). */
r.post('/logistics/parcels/:id/vendor-pickup', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const sub = await prisma.vendorOrder.findUnique({ where: { id: String(req.params.id) } });
  if (!sub) throw notFound('Parcel');
  if (sub.fulfilment !== 'VENDOR' || sub.status !== 'READY_FOR_COURIER_COLLECTION') throw conflict('This parcel is not a vendor parcel waiting for the courier.');
  await createVendorPickup(sub.id);
  res.json({ shipments: (await prisma.shipment.findMany({ where: { vendorOrderId: sub.id }, include: shipmentInclude })).map(shipmentView) });
}));

r.get('/logistics/parcels/:id/events', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const events = await prisma.shipmentEvent.findMany({ where: { vendorOrderId: String(req.params.id) }, orderBy: { createdAt: 'asc' } });
  res.json({ items: events.map((e) => ({ at: e.createdAt.toISOString(), type: e.type, message: e.message, location: e.location, source: e.source, visible: e.visible, actorRole: e.actorRole, internal: e.internal })) });
}));

r.get('/logistics/webhook-events', manage, validate(z.object({ outcome: z.string().max(30).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { outcome?: string; page: number; pageSize: number };
  const where: Prisma.ShipmentWebhookEventWhereInput = q.outcome ? { outcome: q.outcome } : {};
  const [total, rows] = await Promise.all([prisma.shipmentWebhookEvent.count({ where }), prisma.shipmentWebhookEvent.findMany({ where, orderBy: { receivedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map((w) => ({ id: w.id, at: w.receivedAt.toISOString(), event: w.event, providerOrderId: w.providerOrderId, outcome: w.outcome, detail: w.detail })), total, q.page, q.pageSize));
}));

r.get('/logistics/discrepancies', manage, validate(z.object({ resolved: z.enum(['true', 'false']).optional() }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as { resolved?: string };
  const rows = await prisma.manifestDiscrepancy.findMany({ where: q.resolved ? { resolved: q.resolved === 'true' } : {}, orderBy: { createdAt: 'desc' }, take: 200 });
  res.json({ items: rows.map((d) => ({ id: d.id, atType: d.atType, atId: d.atId, kind: d.kind, trackingNumber: d.trackingNumber, note: d.note, resolved: d.resolved, createdAt: d.createdAt.toISOString() })) });
}));

r.get('/logistics/dc-performance', manage, validate(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as { from?: string; to?: string };
  const dcs = await prisma.distributionCentre.findMany({ orderBy: { code: 'asc' } });
  res.json({ items: await Promise.all(dcs.map(async (d) => ({ dc: { id: d.id, code: d.code, name: d.name }, ...(await dcPerformance([d.id], q.from, q.to)) }))) });
}));

// ───────────────────────────── mock delivery simulator (development only)

function simulatorAllowed() {
  if (isProduction || !env.SHIPDAY_SIMULATOR) throw new AppError(404, 'Not found.', 'not_found');
  if (env.SHIPDAY_MODE !== 'mock') throw conflict('The simulator only works with the mock delivery provider. With live Shipday, move the delivery from Shipday.');
}

/** Moves a mock delivery one step on (assigned, picked up, on the way, completed) through the same code as a real Shipday event. */
r.post('/logistics/simulator/shipments/:id/advance', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  simulatorAllowed();
  res.json(await advanceSimulated(String(req.params.id)));
}));

/** Makes a mock delivery fail, the way a driver reporting "could not deliver" would. */
r.post('/logistics/simulator/shipments/:id/fail', manage, validate(idParam, 'params'), validate(z.object({ reason: z.string().trim().min(3).max(300).default('Nobody was home') })), asyncHandler(async (req, res) => {
  simulatorAllowed();
  res.json(await failSimulated(String(req.params.id), req.body.reason));
}));

// ───────────────────────────── warehouses and distribution centres: switch on or off

const activeBody = z.object({ active: z.boolean() });

/** Switching a warehouse off is refused while it still has work in progress, so no order is stranded. */
r.patch('/logistics/warehouses/:id', manage, validate(idParam, 'params'), validate(activeBody), asyncHandler(async (req, res) => {
  const w = await prisma.warehouse.findUnique({ where: { id: String(req.params.id) } });
  if (!w) throw notFound('Warehouse');
  const active = req.body.active as boolean;
  if (!active && w.active) {
    const [parcels, inbound, transfers] = await Promise.all([
      prisma.vendorOrder.count({ where: { warehouseId: w.id, status: { in: ['PAYMENT_CONFIRMED', 'PICKING', 'PACKED'] } } }),
      prisma.inboundShipment.count({ where: { warehouseId: w.id, status: { in: ['SUBMITTED', 'RECEIVING'] } } }),
      prisma.stockTransfer.count({ where: { OR: [{ fromWarehouseId: w.id }, { toWarehouseId: w.id }], status: { in: ['REQUESTED', 'APPROVED', 'IN_TRANSIT'] } } }),
    ]);
    if (parcels || inbound || transfers) throw conflict(`This warehouse still has work in progress (${parcels} parcel(s), ${inbound} inbound shipment(s), ${transfers} transfer(s)). Finish or cancel it first.`);
  }
  const updated = await prisma.$transaction(async (tx) => {
    const x = await tx.warehouse.update({ where: { id: w.id }, data: { active } });
    await audit(req, 'warehouse.active', 'warehouse', w.id, { active: w.active }, { active }, tx);
    return x;
  });
  res.json({ id: updated.id, code: updated.code, active: updated.active });
}));

r.get('/logistics/distribution-centres', manage, asyncHandler(async (_req, res) => {
  const rows = await prisma.distributionCentre.findMany({
    include: { province: true, warehouse: { select: { code: true, name: true } }, staff: { include: { user: { select: { firstName: true, lastName: true, email: true } } } } },
    orderBy: { code: 'asc' },
  });
  res.json({ items: rows.map((d) => ({ id: d.id, code: d.code, name: d.name, city: d.city, province: d.province.name, active: d.active, warehouse: d.warehouse, staff: d.staff.map((s) => ({ name: `${s.user.firstName} ${s.user.lastName}`, email: s.user.email, position: s.position })) })) });
}));

r.patch('/logistics/distribution-centres/:id', manage, validate(idParam, 'params'), validate(activeBody), asyncHandler(async (req, res) => {
  const d = await prisma.distributionCentre.findUnique({ where: { id: String(req.params.id) } });
  if (!d) throw notFound('Distribution centre');
  const active = req.body.active as boolean;
  if (!active && d.active) {
    const parcels = await prisma.vendorOrder.count({ where: { status: { in: ['DISPATCHED_TO_DC', 'RECEIVED_AT_DC'] }, shipments: { some: { toDcId: d.id } } } });
    if (parcels) throw conflict(`This distribution centre still has ${parcels} parcel(s) on the way or on its floor.`);
  }
  const updated = await prisma.$transaction(async (tx) => {
    const x = await tx.distributionCentre.update({ where: { id: d.id }, data: { active } });
    await audit(req, 'distribution_centre.active', 'distribution_centre', d.id, { active: d.active }, { active }, tx);
    return x;
  });
  res.json({ id: updated.id, code: updated.code, active: updated.active });
}));
