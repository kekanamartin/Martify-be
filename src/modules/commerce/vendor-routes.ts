import { z } from 'zod';
import type { OrderStatus } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { forbidden, notFound } from '../../lib/errors';
import { changeStatus, vendorCancelItem } from './orders';
import { invoiceView, renderInvoicePdf } from './invoices';
import { salesCsv, salesQuery, salesReport } from './reports';
import { promotionInclude, promotionSchema, promotionView, savePromotion } from './marketing';
import { STATUS_LABEL, STATUS_ORDER, VENDOR_TRANSITIONS } from './status';
import { actorFrom, vendorFor } from './common';
import { vendorOrderInclude, vendorOrderView } from './views';

/** Vendor Central for Module 2: the vendor's own sub-orders, invoices, promotions, reviews and sales. */
const r = secureRouter('/vendor');
const orders = perm('vendor.orders');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });

const listQuery = z.object({
  status: z.enum(STATUS_ORDER as [OrderStatus, ...OrderStatus[]]).optional(),
  /** "to_process" = paid and waiting for the vendor. */
  view: z.enum(['all', 'to_process', 'open', 'done']).default('all'),
  q: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const VIEW_STATUSES: Record<string, OrderStatus[] | undefined> = {
  to_process: ['AWAITING_VENDOR_PROCESSING', 'PROCESSING', 'PAYMENT_CONFIRMED'],
  open: STATUS_ORDER.filter((s) => !['DELIVERED', 'COLLECTED_BY_CUSTOMER', 'CANCELLED', 'REFUNDED', 'PENDING_PAYMENT', 'PAYMENT_FAILED'].includes(s)),
  done: ['DELIVERED', 'COLLECTED_BY_CUSTOMER', 'CANCELLED', 'REFUNDED', 'RETURNED', 'PARTIALLY_REFUNDED'],
};

r.get('/orders', orders, validate(listQuery, 'query'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const q = req.query as unknown as z.infer<typeof listQuery>;
  // Unpaid orders are not shown to vendors: nothing is to be sent until payment is confirmed.
  const statusFilter = q.status ? { equals: q.status } : { in: VIEW_STATUSES[q.view] ?? STATUS_ORDER.filter((s) => s !== 'PENDING_PAYMENT' && s !== 'PAYMENT_FAILED') };
  const where = {
    vendorId: v.id,
    status: statusFilter,
    ...(q.q ? { OR: [{ subOrderNumber: { contains: q.q.toUpperCase() } }, { trackingNumber: { contains: q.q.toUpperCase() } }] } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.vendorOrder.count({ where }),
    prisma.vendorOrder.findMany({ where, include: vendorOrderInclude, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map(vendorOrderView), total, q.page, q.pageSize));
}));

/** The vendor's own sub-order; another vendor's id is "not found". */
async function ownSubOrder(vendorId: string, id: string) {
  const s = await prisma.vendorOrder.findFirst({ where: { id, vendorId, status: { notIn: ['PENDING_PAYMENT', 'PAYMENT_FAILED'] } }, include: vendorOrderInclude });
  if (!s) throw notFound('Order');
  return s;
}

r.get('/orders/:id', orders, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const s = await ownSubOrder(v.id, String(req.params.id));
  res.json({ ...vendorOrderView(s), nextStatuses: s.fulfilment === 'VENDOR' ? (VENDOR_TRANSITIONS[s.status] ?? []).map((x) => ({ status: x, label: STATUS_LABEL[x] })) : [] });
}));

const statusSchema = z.object({
  status: z.enum(STATUS_ORDER as [OrderStatus, ...OrderStatus[]]),
  reason: z.string().trim().max(300).optional(),
  courierReference: z.string().trim().max(60).optional(),
});

/** Vendors move their own vendor-fulfilled parcels: start processing, ready for courier collection. */
r.post('/orders/:id/status', orders, validate(idParam, 'params'), validate(statusSchema), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const s = await ownSubOrder(v.id, String(req.params.id));
  if (s.fulfilment !== 'VENDOR') throw forbidden('Warehouse-fulfilled orders are processed by the Martify warehouse.');
  const allowed = VENDOR_TRANSITIONS[s.status] ?? [];
  if (!allowed.includes(req.body.status)) throw forbidden(`From “${STATUS_LABEL[s.status]}” you can only move this order to: ${allowed.map((x) => STATUS_LABEL[x]).join(', ') || 'nothing (Martify handles the next steps)'}.`);
  await changeStatus(s.id, req.body.status, actorFrom(req, 'VENDOR'), req.body.reason, req.body.courierReference !== undefined ? { courierReference: req.body.courierReference || null } : {});
  res.json(vendorOrderView(await ownSubOrder(v.id, s.id)));
}));

const cancelItemSchema = z.object({ quantity: z.coerce.number().int().min(1).optional(), reason: z.string().trim().max(300).default('Out of stock') });

/** Vendor cannot supply an item: the units are cancelled, stock set to zero and the customer refunded. */
r.post('/orders/:id/items/:itemId/cancel', orders, validate(z.object({ id: z.string().uuid(), itemId: z.string().uuid() }), 'params'), validate(cancelItemSchema), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const s = await ownSubOrder(v.id, String(req.params.id));
  const result = await vendorCancelItem(s.id, String(req.params.itemId), req.body.quantity, req.body.reason, actorFrom(req, 'VENDOR'));
  res.json({ ...result, order: vendorOrderView(await prisma.vendorOrder.findUniqueOrThrow({ where: { id: s.id }, include: vendorOrderInclude })) });
}));

r.get('/invoices', orders, asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  res.json({ items: (await prisma.invoice.findMany({ where: { vendorId: v.id }, orderBy: { issuedAt: 'desc' }, take: 500 })).map(invoiceView) });
}));

r.get('/invoices/:id/pdf', orders, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const inv = await prisma.invoice.findFirst({ where: { id: String(req.params.id), vendorId: v.id } });
  if (!inv) throw notFound('Invoice');
  res.type('application/pdf').setHeader('Content-Disposition', `attachment; filename="${inv.invoiceNumber}.pdf"`);
  res.send(renderInvoicePdf(inv));
}));

/** Sales report for the vendor's own sub-orders (vendor filter is ignored: always the own store). */
r.get('/reports/sales', orders, validate(salesQuery, 'query'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const q = req.query as unknown as z.infer<typeof salesQuery>;
  const report = await salesReport({ ...q, groupBy: q.groupBy === 'vendor' ? 'day' : q.groupBy }, v.id);
  if (q.format === 'csv') {
    res.type('text/csv').setHeader('Content-Disposition', `attachment; filename="martify-sales-${v.slug}.csv"`);
    res.send(salesCsv(report));
    return;
  }
  res.json(report);
}));

// ───────────────────────────── promotions on own products (vendor-funded)
r.get('/promotions', orders, asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  res.json({ items: (await prisma.promotion.findMany({ where: { vendorId: v.id }, include: promotionInclude, orderBy: { startsAt: 'desc' } })).map(promotionView) });
}));

r.post('/promotions', orders, validate(promotionSchema), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  if (v.status !== 'APPROVED') throw forbidden('Your store must be approved before you can run promotions.');
  res.status(201).json(promotionView(await savePromotion(req.body, { vendorId: v.id, createdById: req.user!.id })));
}));

r.put('/promotions/:id', orders, validate(idParam, 'params'), validate(promotionSchema), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const p = await prisma.promotion.findFirst({ where: { id: String(req.params.id), vendorId: v.id } });
  if (!p) throw notFound('Promotion');
  res.json(promotionView(await savePromotion(req.body, { vendorId: v.id, createdById: req.user!.id, id: p.id })));
}));

r.delete('/promotions/:id', orders, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const { count } = await prisma.promotion.updateMany({ where: { id: String(req.params.id), vendorId: v.id }, data: { active: false } });
  if (!count) throw notFound('Promotion');
  res.status(204).end();
}));

r.post('/promotions/:id/activate', orders, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const p = await prisma.promotion.findFirst({ where: { id: String(req.params.id), vendorId: v.id } });
  if (!p) throw notFound('Promotion');
  res.json(promotionView(await prisma.promotion.update({ where: { id: p.id }, data: { active: true }, include: promotionInclude })));
}));

// ───────────────────────────── reviews of own products (published)
r.get('/reviews', orders, asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const rows = await prisma.productReview.findMany({ where: { status: 'PUBLISHED', product: { vendorId: v.id } }, include: { product: { select: { slug: true, name: true } }, user: { select: { firstName: true, lastName: true } } }, orderBy: { createdAt: 'desc' }, take: 500 });
  res.json({ items: rows.map((x) => ({ id: x.id, productId: x.product.slug, productName: x.product.name, rating: x.rating, title: x.title, body: x.body, author: `${x.user.firstName} ${x.user.lastName[0] ?? ''}.`, createdAt: x.createdAt.toISOString() })) });
}));

export default r;
