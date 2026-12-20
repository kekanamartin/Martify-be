import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { audit } from '../../services/audit';
import { getSettings } from '../../services/settings';
import { actorFrom, type Actor } from '../commerce/common';
import { moveStock } from './ledger';
import { ensureMartifyCode, renderLabelsPdf, resolveScan } from './codes';
import { needWarehouseAssignment, requireWarehouse, scopeFor, type Scope } from './scope';
import { inTransitUnits, itemBrief, planTake, productBrief } from './stock-views';
import { nextReference } from './references';
import { notify } from '../../services/notifications';
import { env } from '../../config/env';

/** Warehouse portal: bins, stock, the ledger, inbound deliveries from vendors, stock transfers and barcode labels. */
export const warehouseRoutes = secureRouter('/warehouse');
const r = warehouseRoutes;
const portal = perm('warehouse.portal', 'logistics.manage');
const inbound = perm('warehouse.inbound', 'logistics.manage');
const manage = perm('warehouse.manage', 'logistics.manage');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });
const warehouseActor = (req: Parameters<typeof actorFrom>[0]): Actor => actorFrom(req, 'WAREHOUSE');

const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) };

/** Which warehouse a request is about: the one named (must be in scope), or the person's own when they have just one. */
async function warehouseIdsFor(scope: Scope, requested?: string) {
  needWarehouseAssignment(scope);
  if (requested) {
    requireWarehouse(scope, requested, 'Warehouse');
    return [requested];
  }
  return scope.all ? (await prisma.warehouse.findMany({ select: { id: true } })).map((w) => w.id) : scope.warehouseIds;
}

// ───────────────────────────── me and bins

r.get('/me', portal, asyncHandler(async (req, res) => {
  const scope = await scopeFor(req);
  const ids = await warehouseIdsFor(scope);
  const [warehouses, toPick, picking, packed, inboundOpen, transfersOpen, returnsExpected] = await Promise.all([
    prisma.warehouse.findMany({ where: { id: { in: ids } }, include: { province: true }, orderBy: { code: 'asc' } }),
    prisma.vendorOrder.count({ where: { warehouseId: { in: ids }, fulfilment: 'WAREHOUSE', status: 'PAYMENT_CONFIRMED' } }),
    prisma.vendorOrder.count({ where: { warehouseId: { in: ids }, status: 'PICKING' } }),
    prisma.vendorOrder.count({ where: { warehouseId: { in: ids }, status: 'PACKED' } }),
    prisma.inboundShipment.count({ where: { warehouseId: { in: ids }, status: { in: ['SUBMITTED', 'RECEIVING'] } } }),
    prisma.stockTransfer.count({ where: { OR: [{ fromWarehouseId: { in: ids } }, { toWarehouseId: { in: ids } }], status: { in: ['REQUESTED', 'APPROVED', 'IN_TRANSIT'] } } }),
    prisma.returnRequest.count({ where: { warehouseId: { in: ids }, status: 'IN_TRANSIT' } }),
  ]);
  const cfg = await getSettings(['warehouse.adjustment_reasons', 'retail_point.max_parcel_kg']);
  // Only people who may request a transfer need the list of destination warehouses (name and id only, no stock).
  const everyWarehouse = !req.user!.permissions.has('warehouse.manage') && !req.user!.permissions.has('logistics.manage') ? [] : await prisma.warehouse.findMany({ where: { active: true }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } });
  res.json({
    settings: { adjustmentReasons: (cfg['warehouse.adjustment_reasons'] ?? []) as string[], retailPointMaxKg: Number(cfg['retail_point.max_parcel_kg'] ?? 20) },
    allWarehouses: everyWarehouse,
    roles: req.user!.roles,
    can: { inbound: req.user!.permissions.has('warehouse.inbound'), fulfil: req.user!.permissions.has('warehouse.fulfil'), manage: req.user!.permissions.has('warehouse.manage'), approveTransfers: req.user!.permissions.has('logistics.manage') },
    warehouses: warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name, city: w.city, province: w.province.name })),
    queues: { toPick, picking, packed, inboundOpen, transfersOpen, returnsExpected },
  });
}));

r.get('/locations', portal, validate(z.object({ warehouseId: z.string().uuid().optional() }), 'query'), asyncHandler(async (req, res) => {
  const ids = await warehouseIdsFor(await scopeFor(req), (req.query as { warehouseId?: string }).warehouseId);
  const rows = await prisma.storageLocation.findMany({ where: { warehouseId: { in: ids } }, include: { inventory: { select: { quantityOnHand: true } } }, orderBy: [{ warehouseId: 'asc' }, { code: 'asc' }] });
  res.json({ items: rows.map((l) => ({ id: l.id, warehouseId: l.warehouseId, code: l.code, description: l.description, active: l.active, units: l.inventory.reduce((n, i) => n + i.quantityOnHand, 0) })) });
}));

const locationBody = z.object({ warehouseId: z.string().uuid(), code: z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9-]+$/, 'Letters, numbers and - only.').transform((v) => v.toUpperCase()), description: z.string().trim().max(120).optional() });

r.post('/locations', manage, validate(locationBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof locationBody>;
  requireWarehouse(await scopeFor(req), b.warehouseId, 'Warehouse');
  if (await prisma.storageLocation.findUnique({ where: { warehouseId_code: { warehouseId: b.warehouseId, code: b.code } } })) throw conflict(`Bin ${b.code} already exists in this warehouse.`);
  const l = await prisma.storageLocation.create({ data: { warehouseId: b.warehouseId, code: b.code, description: b.description ?? null } });
  await audit(req, 'storage_location.create', 'storage_location', l.id, null, l);
  res.status(201).json({ id: l.id, code: l.code, description: l.description, active: l.active });
}));

r.patch('/locations/:id', manage, validate(idParam, 'params'), validate(z.object({ description: z.string().trim().max(120).optional(), active: z.boolean().optional() })), asyncHandler(async (req, res) => {
  const l = await prisma.storageLocation.findUnique({ where: { id: String(req.params.id) } });
  if (!l) throw notFound('Bin');
  requireWarehouse(await scopeFor(req), l.warehouseId, 'Bin');
  if (req.body.active === false && (await prisma.inventory.count({ where: { storageLocationId: l.id, quantityOnHand: { gt: 0 } } }))) throw conflict('This bin still holds stock. Move it first.');
  const x = await prisma.storageLocation.update({ where: { id: l.id }, data: req.body });
  await audit(req, 'storage_location.update', 'storage_location', l.id, l, x);
  res.json({ id: x.id, code: x.code, description: x.description, active: x.active });
}));

// ───────────────────────────── stock, ledger, adjustments

const stockQuery = z.object({ warehouseId: z.string().uuid().optional(), q: z.string().trim().max(60).optional(), ...pagination });

r.get('/stock', portal, validate(stockQuery, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof stockQuery>;
  const ids = await warehouseIdsFor(await scopeFor(req), q.warehouseId);
  const rows = await prisma.inventory.findMany({
    where: { warehouseId: { in: ids }, ...(q.q ? { product: { OR: [{ name: { contains: q.q, mode: 'insensitive' } }, { sku: { contains: q.q, mode: 'insensitive' } }, { barcode: { contains: q.q } }, { martifyCode: { contains: q.q.toUpperCase() } }] } } : {}) },
    include: { product: productBrief, variant: true, storageLocation: true, warehouse: { select: { code: true, name: true } } },
  });
  const transit = await inTransitUnits(ids);
  const key = (w: string, p: string, v: string | null) => `${w}|${p}|${v ?? ''}`;
  const lines = new Map<string, { warehouseId: string; warehouse: string; item: ReturnType<typeof itemBrief>; onHand: number; reserved: number; damaged: number; bins: { inventoryId: string; code: string | null; onHand: number }[]; incoming: number; outgoing: number }>();
  for (const row of rows) {
    const k = key(row.warehouseId, row.productId, row.variantId);
    const l = lines.get(k) ?? { warehouseId: row.warehouseId, warehouse: row.warehouse.code, item: itemBrief(row.product, row.variant), onHand: 0, reserved: 0, damaged: 0, bins: [], incoming: 0, outgoing: 0 };
    l.onHand += row.quantityOnHand; l.reserved += row.quantityReserved; l.damaged += row.quantityDamaged;
    l.bins.push({ inventoryId: row.id, code: row.storageLocation?.code ?? null, onHand: row.quantityOnHand });
    lines.set(k, l);
  }
  // Stock in transit shows against the product at the destination (and as "leaving" at the source) even before it has a row there.
  const missing = transit.filter((t) => !lines.has(key(t.toWarehouseId, t.productId, t.variantId)) && ids.includes(t.toWarehouseId));
  if (missing.length && !q.q) {
    const prods = await prisma.product.findMany({ where: { id: { in: missing.map((m) => m.productId) } }, ...productBrief });
    const wh = await prisma.warehouse.findMany({ where: { id: { in: ids } }, select: { id: true, code: true } });
    for (const m of missing) {
      const p = prods.find((x) => x.id === m.productId);
      if (p) lines.set(key(m.toWarehouseId, m.productId, m.variantId), { warehouseId: m.toWarehouseId, warehouse: wh.find((w) => w.id === m.toWarehouseId)?.code ?? '', item: itemBrief(p), onHand: 0, reserved: 0, damaged: 0, bins: [], incoming: 0, outgoing: 0 });
    }
  }
  for (const t of transit) {
    const inc = lines.get(key(t.toWarehouseId, t.productId, t.variantId));
    if (inc) inc.incoming += t.units;
    const out = lines.get(key(t.fromWarehouseId, t.productId, t.variantId));
    if (out) out.outgoing += t.units;
  }
  const all = [...lines.values()].sort((a, b) => a.warehouse.localeCompare(b.warehouse) || a.item.name.localeCompare(b.item.name))
    .map((l) => ({ ...l, available: Math.max(0, l.onHand - l.reserved) }));
  res.json({ ...pageOf(all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), all.length, q.page, q.pageSize), totals: { onHand: all.reduce((n, l) => n + l.onHand, 0), reserved: all.reduce((n, l) => n + l.reserved, 0), damaged: all.reduce((n, l) => n + l.damaged, 0), inTransit: transit.filter((t) => ids.includes(t.toWarehouseId)).reduce((n, t) => n + t.units, 0) } });
}));

export const movementWhere = (ids: string[], q: { productId?: string; type?: string; from?: string; to?: string }): Prisma.InventoryMovementWhereInput => ({
  warehouseId: { in: ids },
  ...(q.productId ? { productId: q.productId } : {}),
  ...(q.type ? { type: q.type } : {}),
  ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: new Date(`${q.from}T00:00:00.000+02:00`) } : {}), ...(q.to ? { lte: new Date(`${q.to}T23:59:59.999+02:00`) } : {}) } } : {}),
});

const movementQuery = z.object({ warehouseId: z.string().uuid().optional(), productId: z.string().uuid().optional(), type: z.string().max(30).optional(), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), ...pagination });

export async function movementRows(where: Prisma.InventoryMovementWhereInput, skip?: number, take?: number) {
  const rows = await prisma.inventoryMovement.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take, include: { product: { select: { name: true, sku: true } }, warehouse: { select: { code: true } } } });
  const users = await prisma.user.findMany({ where: { id: { in: rows.map((m) => m.createdById).filter((x): x is string => !!x) } }, select: { id: true, firstName: true, lastName: true } });
  const locs = await prisma.storageLocation.findMany({ where: { id: { in: rows.map((m) => m.storageLocationId).filter((x): x is string => !!x) } }, select: { id: true, code: true } });
  return rows.map((m) => {
    const u = users.find((x) => x.id === m.createdById);
    return {
      id: m.id, at: m.createdAt.toISOString(), warehouse: m.warehouse.code, productId: m.productId, product: m.product.name, sku: m.product.sku, bin: locs.find((l) => l.id === m.storageLocationId)?.code ?? null,
      type: m.type, bucket: m.bucket, quantity: m.quantity, before: m.quantityBefore, after: m.quantityAfter, reference: m.reference, reason: m.reason, note: m.note,
      by: u ? `${u.firstName} ${u.lastName}` : m.createdByRole ?? 'System', role: m.createdByRole,
    };
  });
}

/** The stock ledger: who changed stock, when, why, and the quantity before and after. */
r.get('/movements', portal, validate(movementQuery, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof movementQuery>;
  const ids = await warehouseIdsFor(await scopeFor(req), q.warehouseId);
  const where = movementWhere(ids, q);
  const [total, items] = await Promise.all([prisma.inventoryMovement.count({ where }), movementRows(where, (q.page - 1) * q.pageSize, q.pageSize)]);
  res.json(pageOf(items, total, q.page, q.pageSize));
}));

const adjustBody = z.object({
  warehouseId: z.string().uuid(),
  productId: z.string().uuid(),
  variantId: z.string().uuid().nullish(),
  locationCode: z.string().trim().max(20).optional(),
  /** Units to add (positive) or remove (negative). */
  delta: z.number().int().refine((n) => n !== 0, 'Enter a number other than zero.'),
  bucket: z.enum(['ON_HAND', 'DAMAGED']).default('ON_HAND'),
  reason: z.string().trim().min(2, 'Choose a reason.').max(80),
  note: z.string().trim().max(300).optional(),
});

async function locationIdFor(warehouseId: string, code?: string | null) {
  if (!code) return null;
  const loc = await prisma.storageLocation.findUnique({ where: { warehouseId_code: { warehouseId, code: code.toUpperCase() } } });
  if (!loc || !loc.active) throw unprocessable(`Bin ${code.toUpperCase()} does not exist in this warehouse.`, { fields: { locationCode: 'Unknown bin.' } });
  return loc.id;
}

/** Stock adjustment by an authorised person, with a reason from Settings. Every adjustment is in the ledger and the audit log. */
r.post('/stock/adjust', manage, validate(adjustBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof adjustBody>;
  requireWarehouse(await scopeFor(req), b.warehouseId, 'Warehouse');
  const reasons = ((await getSettings(['warehouse.adjustment_reasons']))['warehouse.adjustment_reasons'] ?? []) as string[];
  if (!reasons.includes(b.reason)) throw unprocessable('Choose one of the listed reasons.', { fields: { reason: `Use one of: ${reasons.join(', ')}.` } });
  if (b.reason === 'Other' && !b.note) throw unprocessable('Add a short note for “Other”.', { fields: { note: 'Required.' } });
  const product = await prisma.product.findUnique({ where: { id: b.productId } });
  if (!product) throw notFound('Product');
  if (b.variantId && !(await prisma.productVariant.findFirst({ where: { id: b.variantId, productId: b.productId } }))) throw unprocessable('That option does not belong to this product.');
  const locationId = await locationIdFor(b.warehouseId, b.locationCode);
  const result = await prisma.$transaction(async (tx) => {
    const m = await moveStock(tx, { warehouseId: b.warehouseId, productId: b.productId, variantId: b.variantId ?? null, locationId, delta: b.delta, type: 'adjustment', bucket: b.bucket, reason: b.reason, note: b.note, actor: warehouseActor(req) });
    await audit(req, 'stock.adjust', 'inventory', m.inventoryId, { quantity: m.before }, { quantity: m.after, reason: b.reason, bucket: b.bucket }, tx);
    return m;
  });
  res.status(201).json({ before: result.before, after: result.after, movementId: result.movementId });
}));

// ───────────────────────────── barcode labels

const labelQuery = z.object({
  productId: z.string().uuid(),
  variantId: z.string().uuid().optional(),
  copies: z.coerce.number().int().min(1).max(240).default(24),
});

/** Printable Martify barcode labels (Code 128) for one product or option. The Martify code is created the first time. */
r.get('/labels.pdf', perm('warehouse.manage', 'warehouse.inbound', 'logistics.manage'), validate(labelQuery, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof labelQuery>;
  const product = await prisma.product.findUnique({ where: { id: q.productId }, include: { variants: true } });
  if (!product) throw notFound('Product');
  const variant = q.variantId ? product.variants.find((v) => v.id === q.variantId) : null;
  if (q.variantId && !variant) throw notFound('Option');
  const code = await prisma.$transaction((tx) => ensureMartifyCode(tx, product.id, variant?.id));
  const pdf = renderLabelsPdf(Array.from({ length: q.copies }, () => ({ code, name: product.name, sku: variant?.sku ?? product.sku, detail: variant ? Object.values(variant.options as Record<string, string>).join(' / ') : undefined })));
  res.type('application/pdf').setHeader('Content-Disposition', `inline; filename="labels-${code}.pdf"`);
  res.send(pdf);
}));

// ───────────────────────────── inbound deliveries (warehouse side)

export const inboundInclude = { vendor: { select: { id: true, businessName: true, email: true, ownerUserId: true } }, warehouse: { select: { id: true, code: true, name: true } }, items: { include: { product: productBrief, variant: true } } } satisfies Prisma.InboundShipmentInclude;
type InboundFull = Prisma.InboundShipmentGetPayload<{ include: typeof inboundInclude }>;

export const inboundView = (s: InboundFull) => ({
  id: s.id, reference: s.reference, status: s.status, vendor: { id: s.vendor.id, name: s.vendor.businessName }, warehouse: s.warehouse, carrier: s.carrier,
  expectedAt: s.expectedAt?.toISOString() ?? null, notes: s.notes, receivingNote: s.receivingNote, createdAt: s.createdAt.toISOString(), startedAt: s.startedAt?.toISOString() ?? null, completedAt: s.completedAt?.toISOString() ?? null,
  items: s.items.map((i) => ({ id: i.id, ...itemBrief(i.product, i.variant), expected: i.expectedQty, received: i.receivedQty, damaged: i.damagedQty, short: Math.max(0, i.expectedQty - i.receivedQty - i.damagedQty), extra: Math.max(0, i.receivedQty + i.damagedQty - i.expectedQty) })),
  totals: { expected: s.items.reduce((n, i) => n + i.expectedQty, 0), received: s.items.reduce((n, i) => n + i.receivedQty, 0), damaged: s.items.reduce((n, i) => n + i.damagedQty, 0) },
});

r.get('/inbound', portal, validate(z.object({ status: z.enum(['SUBMITTED', 'RECEIVING', 'RECEIVED', 'RECEIVED_WITH_DIFFERENCES', 'CANCELLED']).optional(), warehouseId: z.string().uuid().optional(), ...pagination }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { status?: InboundFull['status']; warehouseId?: string; page: number; pageSize: number };
  const ids = await warehouseIdsFor(await scopeFor(req), q.warehouseId);
  const where: Prisma.InboundShipmentWhereInput = { warehouseId: { in: ids }, ...(q.status ? { status: q.status } : {}) };
  const [total, rows] = await Promise.all([prisma.inboundShipment.count({ where }), prisma.inboundShipment.findMany({ where, include: inboundInclude, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(inboundView), total, q.page, q.pageSize));
}));

async function ownInbound(req: Parameters<typeof scopeFor>[0], id: string) {
  const s = await prisma.inboundShipment.findUnique({ where: { id }, include: inboundInclude });
  if (!s) throw notFound('Delivery');
  requireWarehouse(await scopeFor(req), s.warehouseId, 'Delivery');
  return s;
}

r.get('/inbound/:id', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  res.json(inboundView(await ownInbound(req, String(req.params.id))));
}));

r.post('/inbound/:id/start', inbound, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await ownInbound(req, String(req.params.id));
  const { count } = await prisma.inboundShipment.updateMany({ where: { id: s.id, status: 'SUBMITTED' }, data: { status: 'RECEIVING', startedAt: new Date(), receivedById: req.user!.id } });
  if (count !== 1 && s.status !== 'RECEIVING') throw conflict('This delivery cannot be started: it is already finished or cancelled.');
  res.json(inboundView(await ownInbound(req, s.id)));
}));

const scanBody = z.object({
  code: z.string().trim().min(1, 'Scan or type a barcode.').max(60),
  quantity: z.number().int().min(1).max(5000).default(1),
  condition: z.enum(['GOOD', 'DAMAGED']).default('GOOD'),
  locationCode: z.string().trim().max(20).optional(),
});

/** One scan at the receiving bench: good units go on the shelf (ledger "receipt"), damaged units are counted as damaged. */
r.post('/inbound/:id/scan', inbound, validate(idParam, 'params'), validate(scanBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof scanBody>;
  const s = await ownInbound(req, String(req.params.id));
  if (!['SUBMITTED', 'RECEIVING'].includes(s.status)) throw conflict('This delivery is already finished or cancelled.');
  const line = await resolveScan(b.code, s.items.map((i) => ({ productId: i.productId, variantId: i.variantId, item: i })));
  const locationId = await locationIdFor(s.warehouseId, b.locationCode);
  const out = await prisma.$transaction(async (tx) => {
    if (s.status === 'SUBMITTED') await tx.inboundShipment.update({ where: { id: s.id }, data: { status: 'RECEIVING', startedAt: new Date(), receivedById: req.user!.id } });
    const item = line.item;
    const actor = warehouseActor(req);
    if (b.condition === 'GOOD') {
      await moveStock(tx, { warehouseId: s.warehouseId, productId: item.productId, variantId: item.variantId, locationId, delta: b.quantity, type: 'receipt', reference: s.reference, actor, reason: 'Vendor delivery' });
      await tx.inboundItem.update({ where: { id: item.id }, data: { receivedQty: { increment: b.quantity } } });
    } else {
      await moveStock(tx, { warehouseId: s.warehouseId, productId: item.productId, variantId: item.variantId, locationId, delta: b.quantity, type: 'damage', bucket: 'DAMAGED', reference: s.reference, actor, reason: 'Damaged on arrival' });
      await tx.inboundItem.update({ where: { id: item.id }, data: { damagedQty: { increment: b.quantity } } });
    }
    return tx.inboundItem.findUniqueOrThrow({ where: { id: item.id } });
  });
  res.json({ itemId: out.id, expected: out.expectedQty, received: out.receivedQty, damaged: out.damagedQty, remaining: Math.max(0, out.expectedQty - out.receivedQty - out.damagedQty), extra: Math.max(0, out.receivedQty + out.damagedQty - out.expectedQty) });
}));

/** Finishes receiving. Anything not scanned is "short"; the vendor is told what arrived. */
r.post('/inbound/:id/complete', inbound, validate(idParam, 'params'), validate(z.object({ note: z.string().trim().max(500).optional() })), asyncHandler(async (req, res) => {
  const s = await ownInbound(req, String(req.params.id));
  if (!['SUBMITTED', 'RECEIVING'].includes(s.status)) throw conflict('This delivery is already finished or cancelled.');
  const exact = s.items.every((i) => i.receivedQty + i.damagedQty === i.expectedQty && i.damagedQty === 0);
  const { count } = await prisma.inboundShipment.updateMany({ where: { id: s.id, status: { in: ['SUBMITTED', 'RECEIVING'] } }, data: { status: exact ? 'RECEIVED' : 'RECEIVED_WITH_DIFFERENCES', completedAt: new Date(), receivedById: req.user!.id, receivingNote: req.body.note ?? null, startedAt: s.startedAt ?? new Date() } });
  if (count !== 1) throw conflict('This delivery was changed by someone else. Refresh and try again.');
  const done = await ownInbound(req, s.id);
  const summary = done.items.map((i) => `${i.product.name}${i.variant ? ` (${Object.values(i.variant.options as Record<string, string>).join(' / ')})` : ''}: expected ${i.expectedQty}, good ${i.receivedQty}, damaged ${i.damagedQty}, short ${Math.max(0, i.expectedQty - i.receivedQty - i.damagedQty)}`).join('\n');
  await notify('inbound.received', { userId: done.vendor.ownerUserId, email: done.vendor.email }, { vendorName: done.vendor.businessName, reference: done.reference, warehouseName: done.warehouse.name, summary }, '/vendor/inbound');
  res.json(inboundView(done));
}));

// ───────────────────────────── stock transfers between warehouses

export const transferInclude = { from: { select: { id: true, code: true, name: true } }, to: { select: { id: true, code: true, name: true } }, items: { include: { product: productBrief, variant: true } } } satisfies Prisma.StockTransferInclude;
type TransferFull = Prisma.StockTransferGetPayload<{ include: typeof transferInclude }>;

export const transferView = (t: TransferFull) => ({
  id: t.id, reference: t.reference, status: t.status, from: t.from, to: t.to, reason: t.reason, decisionNote: t.decisionNote,
  requestedAt: t.requestedAt.toISOString(), approvedAt: t.approvedAt?.toISOString() ?? null, dispatchedAt: t.dispatchedAt?.toISOString() ?? null, receivedAt: t.receivedAt?.toISOString() ?? null,
  items: t.items.map((i) => ({ id: i.id, ...itemBrief(i.product, i.variant), quantity: i.quantity, dispatched: i.dispatchedQty, received: i.receivedQty, damaged: i.damagedQty, inTransit: t.status === 'IN_TRANSIT' ? i.dispatchedQty - i.receivedQty - i.damagedQty : 0 })),
});

const transferBody = z.object({
  fromWarehouseId: z.string().uuid(),
  toWarehouseId: z.string().uuid(),
  reason: z.string().trim().max(300).optional(),
  items: z.array(z.object({ productId: z.string().uuid(), variantId: z.string().uuid().nullish(), quantity: z.number().int().min(1).max(100_000) })).min(1, 'Add at least one product.').max(100),
});

/** A warehouse asks for stock from another warehouse. An administrator approves it before anything moves. */
r.post('/transfers', manage, validate(transferBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof transferBody>;
  if (b.fromWarehouseId === b.toWarehouseId) throw unprocessable('Choose two different warehouses.', { fields: { toWarehouseId: 'Must differ from the sending warehouse.' } });
  const scope = await scopeFor(req);
  if (!scope.all && !scope.warehouseIds.includes(b.fromWarehouseId) && !scope.warehouseIds.includes(b.toWarehouseId)) throw notFound('Warehouse');
  const wh = await prisma.warehouse.findMany({ where: { id: { in: [b.fromWarehouseId, b.toWarehouseId] }, active: true } });
  if (wh.length !== 2) throw notFound('Warehouse');
  const products = await prisma.product.findMany({ where: { id: { in: b.items.map((i) => i.productId) } }, select: { id: true } });
  if (products.length !== new Set(b.items.map((i) => i.productId)).size) throw notFound('Product');
  const created = await prisma.$transaction(async (tx) => {
    const t = await tx.stockTransfer.create({ data: { reference: await nextReference(tx, 'TRF'), fromWarehouseId: b.fromWarehouseId, toWarehouseId: b.toWarehouseId, reason: b.reason ?? null, requestedById: req.user!.id, items: { create: b.items.map((i) => ({ productId: i.productId, variantId: i.variantId ?? null, quantity: i.quantity })) } }, include: transferInclude });
    await audit(req, 'transfer.request', 'stock_transfer', t.id, null, { reference: t.reference }, tx);
    return t;
  });
  res.status(201).json(transferView(created));
}));

r.get('/transfers', portal, validate(z.object({ status: z.enum(['REQUESTED', 'APPROVED', 'REJECTED', 'IN_TRANSIT', 'RECEIVED', 'RECEIVED_WITH_DIFFERENCES', 'CANCELLED']).optional(), ...pagination }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { status?: TransferFull['status']; page: number; pageSize: number };
  const scope = await scopeFor(req);
  needWarehouseAssignment(scope);
  const where: Prisma.StockTransferWhereInput = { ...(q.status ? { status: q.status } : {}), ...(scope.all ? {} : { OR: [{ fromWarehouseId: { in: scope.warehouseIds } }, { toWarehouseId: { in: scope.warehouseIds } }] }) };
  const [total, rows] = await Promise.all([prisma.stockTransfer.count({ where }), prisma.stockTransfer.findMany({ where, include: transferInclude, orderBy: { requestedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(transferView), total, q.page, q.pageSize));
}));

async function ownTransfer(req: Parameters<typeof scopeFor>[0], id: string, side: 'either' | 'from' | 'to' = 'either') {
  const t = await prisma.stockTransfer.findUnique({ where: { id }, include: transferInclude });
  if (!t) throw notFound('Transfer');
  const scope = await scopeFor(req);
  const ok = side === 'from' ? scope.all || scope.warehouseIds.includes(t.fromWarehouseId) : side === 'to' ? scope.all || scope.warehouseIds.includes(t.toWarehouseId) : scope.all || scope.warehouseIds.includes(t.fromWarehouseId) || scope.warehouseIds.includes(t.toWarehouseId);
  if (!ok) throw notFound('Transfer');
  return t;
}

r.get('/transfers/:id', portal, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  res.json(transferView(await ownTransfer(req, String(req.params.id))));
}));

const decisionBody = z.object({ note: z.string().trim().max(300).optional() });

/** Administrator approval. Needs the sending warehouse to have the stock free at this moment. */
r.post('/transfers/:id/approve', perm('logistics.manage'), validate(idParam, 'params'), validate(decisionBody), asyncHandler(async (req, res) => {
  const t = await ownTransfer(req, String(req.params.id));
  if (t.status !== 'REQUESTED') throw conflict('Only a requested transfer can be approved.');
  for (const i of t.items) {
    const free = (await prisma.inventory.findMany({ where: { warehouseId: t.fromWarehouseId, productId: i.productId, variantId: i.variantId } })).reduce((n, x) => n + Math.max(0, x.quantityOnHand - x.quantityReserved), 0);
    if (free < i.quantity) throw conflict(`${t.from.code} only has ${free} free unit(s) of “${i.product.name}”, but ${i.quantity} were asked for.`);
  }
  const { count } = await prisma.stockTransfer.updateMany({ where: { id: t.id, status: 'REQUESTED' }, data: { status: 'APPROVED', approvedById: req.user!.id, approvedAt: new Date(), decisionNote: req.body.note ?? null } });
  if (count !== 1) throw conflict('This transfer was changed by someone else. Refresh and try again.');
  await audit(req, 'transfer.approve', 'stock_transfer', t.id, { status: t.status }, { status: 'APPROVED' });
  res.json(transferView(await ownTransfer(req, t.id)));
}));

r.post('/transfers/:id/reject', perm('logistics.manage'), validate(idParam, 'params'), validate(decisionBody), asyncHandler(async (req, res) => {
  const t = await ownTransfer(req, String(req.params.id));
  const { count } = await prisma.stockTransfer.updateMany({ where: { id: t.id, status: 'REQUESTED' }, data: { status: 'REJECTED', approvedById: req.user!.id, approvedAt: new Date(), decisionNote: req.body.note ?? null } });
  if (count !== 1) throw conflict('Only a requested transfer can be rejected.');
  await audit(req, 'transfer.reject', 'stock_transfer', t.id, { status: t.status }, { status: 'REJECTED' });
  res.json(transferView(await ownTransfer(req, t.id)));
}));

r.post('/transfers/:id/cancel', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const t = await ownTransfer(req, String(req.params.id));
  const { count } = await prisma.stockTransfer.updateMany({ where: { id: t.id, status: { in: ['REQUESTED', 'APPROVED'] } }, data: { status: 'CANCELLED' } });
  if (count !== 1) throw conflict('Only a transfer that has not been sent yet can be cancelled.');
  res.json(transferView(await ownTransfer(req, t.id)));
}));

/** The sending warehouse sends the goods: stock leaves it now (ledger "transfer_out") and is "in transit" until received. */
r.post('/transfers/:id/dispatch', inbound, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const t = await ownTransfer(req, String(req.params.id), 'from');
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.stockTransfer.updateMany({ where: { id: t.id, status: 'APPROVED' }, data: { status: 'IN_TRANSIT', dispatchedAt: new Date(), dispatchedById: req.user!.id } });
    if (count !== 1) throw conflict('Only an approved transfer can be sent.');
    for (const i of t.items) {
      for (const step of await planTake(tx, t.fromWarehouseId, i.productId, i.variantId, i.quantity)) {
        await moveStock(tx, { warehouseId: t.fromWarehouseId, productId: i.productId, variantId: i.variantId, inventoryId: step.inventoryId, delta: -step.take, type: 'transfer_out', reference: t.reference, reason: `Transfer to ${t.to.code}`, actor: warehouseActor(req) });
      }
      await tx.stockTransferItem.update({ where: { id: i.id }, data: { dispatchedQty: i.quantity } });
    }
  });
  res.json(transferView(await ownTransfer(req, t.id)));
}));

/** The receiving warehouse scans what arrives. Stock only becomes available here now (ledger "transfer_in"). */
r.post('/transfers/:id/scan', inbound, validate(idParam, 'params'), validate(scanBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof scanBody>;
  const t = await ownTransfer(req, String(req.params.id), 'to');
  if (t.status !== 'IN_TRANSIT') throw conflict('This transfer is not on its way.');
  const line = await resolveScan(b.code, t.items.map((i) => ({ productId: i.productId, variantId: i.variantId, item: i })));
  const left = line.item.dispatchedQty - line.item.receivedQty - line.item.damagedQty;
  if (b.quantity > left) throw unprocessable(`Only ${left} more unit(s) of this item are expected.`);
  const locationId = await locationIdFor(t.toWarehouseId, b.locationCode);
  const item = await prisma.$transaction(async (tx) => {
    const actor = warehouseActor(req);
    if (b.condition === 'GOOD') {
      await moveStock(tx, { warehouseId: t.toWarehouseId, productId: line.item.productId, variantId: line.item.variantId, locationId, delta: b.quantity, type: 'transfer_in', reference: t.reference, reason: `Transfer from ${t.from.code}`, actor });
      return tx.stockTransferItem.update({ where: { id: line.item.id }, data: { receivedQty: { increment: b.quantity } } });
    }
    await moveStock(tx, { warehouseId: t.toWarehouseId, productId: line.item.productId, variantId: line.item.variantId, locationId, delta: b.quantity, type: 'damage', bucket: 'DAMAGED', reference: t.reference, reason: 'Damaged in transit', actor });
    return tx.stockTransferItem.update({ where: { id: line.item.id }, data: { damagedQty: { increment: b.quantity } } });
  });
  res.json({ itemId: item.id, dispatched: item.dispatchedQty, received: item.receivedQty, damaged: item.damagedQty, remaining: item.dispatchedQty - item.receivedQty - item.damagedQty });
}));

r.post('/transfers/:id/complete', inbound, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const t = await ownTransfer(req, String(req.params.id), 'to');
  if (t.status !== 'IN_TRANSIT') throw conflict('This transfer is not on its way.');
  const exact = t.items.every((i) => i.receivedQty + i.damagedQty === i.dispatchedQty && i.damagedQty === 0);
  const { count } = await prisma.stockTransfer.updateMany({ where: { id: t.id, status: 'IN_TRANSIT' }, data: { status: exact ? 'RECEIVED' : 'RECEIVED_WITH_DIFFERENCES', receivedAt: new Date(), receivedById: req.user!.id } });
  if (count !== 1) throw conflict('This transfer was changed by someone else. Refresh and try again.');
  res.json(transferView(await ownTransfer(req, t.id)));
}));

void env;
