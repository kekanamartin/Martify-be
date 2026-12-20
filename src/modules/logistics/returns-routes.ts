import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound } from '../../lib/errors';
import { actorFrom, customerFor } from '../commerce/common';
import { adminRouter } from '../admin/router';
import { cancelReturn, createReturn, decideReturn, deliveredAt, dropOffReturn, receiveReturn, returnableQuantities, returnInclude, returnView, returnWindows } from './returns';
import { needRetailPointAssignment, needWarehouseAssignment, requireWarehouse, scopeFor } from './scope';
import { audit } from '../../services/audit';

const self = perm('account.self');
const refParam = z.object({ reference: z.string().trim().min(5).max(30) });
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });

// ───────────────────────────── customer

export const accountReturnRoutes = secureRouter('/account');
const a = accountReturnRoutes;

/** What can be returned from a parcel and until when (so the page can show the windows). */
a.get('/returns/eligibility/:subOrderNumber', self, validate(z.object({ subOrderNumber: z.string().min(5).max(40) }), 'params'), asyncHandler(async (req, res) => {
  const customer = await customerFor(req.user!.id);
  const sub = await prisma.vendorOrder.findFirst({ where: { subOrderNumber: String(req.params.subOrderNumber).toUpperCase(), order: { customerId: customer.id } }, include: { order: true } });
  if (!sub) throw notFound('Parcel');
  const delivered = ['DELIVERED', 'COLLECTED_BY_CUSTOMER'].includes(sub.status) ? await deliveredAt(sub) : null;
  const w = delivered ? await returnWindows(delivered) : null;
  const now = new Date();
  const open = await prisma.returnRequest.findFirst({ where: { vendorOrderId: sub.id, status: { in: ['REQUESTED', 'APPROVED', 'IN_TRANSIT'] } }, select: { reference: true } });
  res.json({
    subOrderNumber: sub.subOrderNumber, status: sub.status, delivered: delivered?.toISOString() ?? null, openReturn: open?.reference ?? null,
    changeOfMindUntil: w?.changeOfMindUntil.toISOString() ?? null, faultyUntil: w?.faultyUntil.toISOString() ?? null,
    changeOfMindOpen: !!w && now <= w.changeOfMindUntil, faultyOpen: !!w && now <= w.faultyUntil,
    items: delivered ? (await returnableQuantities(sub.id)).map((x) => ({ orderItemId: x.item.id, name: x.item.name, image: x.item.imageUrl, returnable: x.left, changeOfMindAllowed: x.changeOfMindAllowed })) : [],
  });
}));

const createBody = z.object({
  subOrderNumber: z.string().trim().min(5).max(40),
  reason: z.enum(['CHANGE_OF_MIND', 'FAULTY', 'WRONG_ITEM', 'DAMAGED_ON_ARRIVAL', 'OTHER']),
  details: z.string().trim().max(1000).optional(),
  method: z.enum(['PICKUP', 'RETAIL_POINT_DROP_OFF']),
  retailPointId: z.string().uuid().optional(),
  items: z.array(z.object({ orderItemId: z.string().uuid(), quantity: z.number().int().min(1).max(1000) })).min(1, 'Choose at least one item.').max(50),
});

a.post('/returns', self, validate(createBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof createBody>;
  const customer = await customerFor(req.user!.id);
  const x = await createReturn({ customerUserId: req.user!.id, customerId: customer.id, ...b }, actorFrom(req, 'CUSTOMER'));
  res.status(201).json(returnView(x));
}));

a.get('/returns', self, validate(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(10) }), 'query'), asyncHandler(async (req, res) => {
  const customer = await customerFor(req.user!.id);
  const q = req.query as unknown as { page: number; pageSize: number };
  const where: Prisma.ReturnRequestWhereInput = { order: { customerId: customer.id }, kind: 'CUSTOMER' };
  const [total, rows] = await Promise.all([prisma.returnRequest.count({ where }), prisma.returnRequest.findMany({ where, include: returnInclude, orderBy: { requestedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(returnView), total, q.page, q.pageSize));
}));

a.get('/returns/:reference', self, validate(refParam, 'params'), asyncHandler(async (req, res) => {
  const customer = await customerFor(req.user!.id);
  const x = await prisma.returnRequest.findFirst({ where: { reference: String(req.params.reference).toUpperCase(), order: { customerId: customer.id }, kind: 'CUSTOMER' }, include: returnInclude });
  if (!x) throw notFound('Return');
  res.json(returnView(x));
}));

a.post('/returns/:reference/cancel', self, validate(refParam, 'params'), asyncHandler(async (req, res) => {
  const customer = await customerFor(req.user!.id);
  await cancelReturn(String(req.params.reference).toUpperCase(), customer.id, actorFrom(req, 'CUSTOMER'));
  res.json({ cancelled: true });
}));

// ───────────────────────────── admin

const admin = perm('returns.manage', 'logistics.manage');
adminRouter.get('/returns', admin, validate(z.object({ status: z.enum(['REQUESTED', 'APPROVED', 'REJECTED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED']).optional(), kind: z.enum(['CUSTOMER', 'UNCOLLECTED', 'FAILED_DELIVERY']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { status?: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'IN_TRANSIT' | 'RECEIVED' | 'CANCELLED'; kind?: 'CUSTOMER' | 'UNCOLLECTED' | 'FAILED_DELIVERY'; page: number; pageSize: number };
  const where: Prisma.ReturnRequestWhereInput = { ...(q.status ? { status: q.status } : {}), ...(q.kind ? { kind: q.kind } : {}) };
  const [total, rows] = await Promise.all([prisma.returnRequest.count({ where }), prisma.returnRequest.findMany({ where, include: returnInclude, orderBy: { requestedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(returnView), total, q.page, q.pageSize));
}));

adminRouter.get('/returns/:id', admin, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const x = await prisma.returnRequest.findUnique({ where: { id: String(req.params.id) }, include: returnInclude });
  if (!x) throw notFound('Return');
  res.json(returnView(x));
}));

const decisionBody = z.object({ note: z.string().trim().max(500).optional(), warehouseId: z.string().uuid().optional() });
for (const decision of ['approve', 'reject'] as const) {
  adminRouter.post(`/returns/:id/${decision}`, perm('returns.manage'), validate(idParam, 'params'), validate(decisionBody), asyncHandler(async (req, res) => {
    const x = await decideReturn(String(req.params.id), decision, req.body.note, req.body.warehouseId, actorFrom(req, 'ADMIN'));
    await audit(req, `return.${decision}`, 'return_request', x.id, null, { status: x.status });
    res.json(returnView(x));
  }));
}

// ───────────────────────────── Retail Point drop-off

export const retailPointReturnRoutes = secureRouter('/retailpoint');
const rpPortal = perm('retailpoint.portal', 'logistics.manage');

retailPointReturnRoutes.get('/returns', rpPortal, asyncHandler(async (req, res) => {
  const scope = await scopeFor(req);
  needRetailPointAssignment(scope);
  const rows = await prisma.returnRequest.findMany({ where: { status: 'APPROVED', method: 'RETAIL_POINT_DROP_OFF', ...(scope.all ? {} : { dropOffRetailPointId: { in: scope.retailPointIds } }) }, include: returnInclude, orderBy: { requestedAt: 'asc' }, take: 100 });
  res.json({ items: rows.map(returnView) });
}));

/** A customer brings back an approved return. The operator enters the return reference. */
retailPointReturnRoutes.post('/returns/dropoff', rpPortal, validate(z.object({ reference: z.string().trim().min(5).max(30) })), asyncHandler(async (req, res) => {
  const scope = await scopeFor(req);
  needRetailPointAssignment(scope);
  await dropOffReturn(String(req.body.reference).toUpperCase(), scope.all ? null : scope.retailPointIds, actorFrom(req, 'RETAIL_POINT'));
  res.json({ droppedOff: true });
}));

// ───────────────────────────── warehouse receiving

export const warehouseReturnRoutes = secureRouter('/warehouse');
const whPortal = perm('warehouse.portal', 'logistics.manage');

warehouseReturnRoutes.get('/returns', whPortal, validate(z.object({ status: z.enum(['IN_TRANSIT', 'RECEIVED']).default('IN_TRANSIT') }), 'query'), asyncHandler(async (req, res) => {
  const scope = await scopeFor(req);
  needWarehouseAssignment(scope);
  const rows = await prisma.returnRequest.findMany({ where: { status: (req.query as { status: 'IN_TRANSIT' | 'RECEIVED' }).status, ...(scope.all ? {} : { warehouseId: { in: scope.warehouseIds } }) }, include: returnInclude, orderBy: { requestedAt: 'asc' }, take: 100 });
  res.json({ items: rows.map(returnView) });
}));

const receiveBody = z.object({
  items: z.array(z.object({ itemId: z.string().uuid(), receivedQty: z.number().int().min(0).max(1000), outcome: z.enum(['RESTOCK', 'DAMAGED']).optional(), note: z.string().trim().max(300).optional() })).min(1),
});

warehouseReturnRoutes.post('/returns/:id/receive', perm('warehouse.inbound', 'logistics.manage'), validate(idParam, 'params'), validate(receiveBody), asyncHandler(async (req, res) => {
  const x = await prisma.returnRequest.findUnique({ where: { id: String(req.params.id) } });
  if (!x) throw notFound('Return');
  requireWarehouse(await scopeFor(req), x.warehouseId, 'Return');
  if (x.status !== 'IN_TRANSIT') throw conflict('This return is not on its way to the warehouse.');
  const done = await receiveReturn(x.id, req.body.items, actorFrom(req, 'WAREHOUSE'));
  const full = await prisma.returnRequest.findUniqueOrThrow({ where: { id: done.id }, include: returnInclude });
  res.json(returnView(full));
}));
