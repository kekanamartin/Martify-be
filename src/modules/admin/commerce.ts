import { z } from 'zod';
import type { OrderStatus, Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { asyncHandler, num, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { env } from '../../config/env';
import { audit } from '../../services/audit';
import { notify, render } from '../../services/notifications';
import { cancelOrder, changeStatus, createRefund, processRefund } from '../commerce/orders';
import { STATUS_LABEL, STATUS_ORDER, TRANSITIONS } from '../commerce/status';
import { actorFrom, isUuid } from '../commerce/common';
import { toCents } from '../commerce/pricing';
import { orderDetailView, orderInclude, orderListInclude, orderSummaryView, vendorOrderInclude, vendorOrderView } from '../commerce/views';
import { recalcProductRatings, couponData, couponSchema, couponView, promotionInclude, promotionSchema, promotionView, savePromotion } from '../commerce/marketing';
import { salesCsv, salesQuery, salesReport } from '../commerce/reports';
import { processDeletion } from '../commerce/privacy';
import { retailPointPublic } from '../commerce/shop-routes';
import { adminRouter as r } from './router';

/** Admin side of Module 2: orders, payments and refunds, coupons, promotions, reviews, support, templates, Retail Points, reports, privacy. */

const idParam = z.object({ id: z.string().uuid('Not a valid id.') });
const page = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) };
const statusEnum = z.enum(STATUS_ORDER as [OrderStatus, ...OrderStatus[]]);

// ───────────────────────────── orders
const orderList = z.object({
  status: statusEnum.optional(),
  paymentState: z.enum(['UNPAID', 'PAID', 'FAILED', 'PARTIALLY_REFUNDED', 'REFUNDED']).optional(),
  vendor: z.string().max(120).optional(),
  q: z.string().trim().max(100).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  ...page,
});

async function vendorIdOf(idOrSlug: string) {
  const v = await prisma.vendor.findFirst({ where: isUuid(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug }, select: { id: true } });
  if (!v) throw notFound('Vendor');
  return v.id;
}

r.get('/orders', perm('orders.read'), validate(orderList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof orderList>;
  const createdAt: Prisma.DateTimeFilter = {};
  if (q.from) createdAt.gte = new Date(`${q.from}T00:00:00+02:00`);
  if (q.to) createdAt.lt = new Date(new Date(`${q.to}T00:00:00+02:00`).getTime() + 86_400_000);
  const where: Prisma.OrderWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.paymentState ? { paymentState: q.paymentState } : {}),
    ...(q.vendor ? { subOrders: { some: { vendorId: await vendorIdOf(q.vendor) } } } : {}),
    ...(q.from || q.to ? { createdAt } : {}),
    ...(q.q
      ? { OR: [{ orderNumber: { contains: q.q, mode: 'insensitive' } }, { email: { contains: q.q, mode: 'insensitive' } }, { subOrders: { some: { trackingNumber: { contains: q.q, mode: 'insensitive' } } } }] }
      : {}),
  };
  const [total, rows, counts] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({ where, include: { ...orderListInclude, customer: { include: { user: { select: { firstName: true, lastName: true } } } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.order.groupBy({ by: ['status'], _count: true }),
  ]);
  res.json({
    ...pageOf(rows.map((o) => ({ ...orderSummaryView(o), email: o.email, customerName: `${o.customer.user.firstName} ${o.customer.user.lastName}`.trim(), paymentState: o.paymentState })), total, q.page, q.pageSize),
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
  });
}));

async function loadOrder(idOrNumber: string) {
  const o = await prisma.order.findFirst({ where: isUuid(idOrNumber) ? { id: idOrNumber } : { orderNumber: idOrNumber }, include: orderInclude });
  if (!o) throw notFound('Order');
  return o;
}

async function adminOrderView(idOrNumber: string) {
  const o = await loadOrder(idOrNumber);
  const subs = await prisma.vendorOrder.findMany({ where: { orderId: o.id }, include: vendorOrderInclude, orderBy: { subOrderNumber: 'asc' } });
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: o.customerId }, include: { user: { select: { id: true, email: true, firstName: true, lastName: true, mobile: true } } } });
  return {
    ...orderDetailView(o),
    id: o.id,
    customer: { id: customer.user.id, email: customer.user.email, name: `${customer.user.firstName} ${customer.user.lastName}`.trim(), phone: customer.user.mobile },
    contact: { email: o.email, phone: o.phone },
    shippingAddress: o.shippingAddress,
    paymentState: o.paymentState,
    pricingSnapshot: o.pricingSnapshot,
    subOrders: subs.map((s) => ({ ...vendorOrderView(s), nextStatuses: TRANSITIONS[s.status].map((x) => ({ status: x, label: STATUS_LABEL[x] })) })),
  };
}

r.get('/orders/:id', perm('orders.read'), asyncHandler(async (req, res) => {
  res.json(await adminOrderView(String(req.params.id)));
}));

const statusBody = z.object({ status: statusEnum, reason: z.string().trim().max(500).optional(), courierReference: z.string().trim().max(80).optional() });

/** Moves one sub-order to a new status. Only transitions allowed by the status engine are accepted. */
r.post('/orders/:id/sub-orders/:subId/status', perm('orders.manage'), validate(statusBody), asyncHandler(async (req, res) => {
  const o = await loadOrder(String(req.params.id));
  const sub = o.subOrders.find((s) => s.id === req.params.subId || s.subOrderNumber === req.params.subId);
  if (!sub) throw notFound('Sub-order');
  const before = { status: sub.status };
  await changeStatus(sub.id, req.body.status, actorFrom(req, 'ADMIN'), req.body.reason ?? null, { courierReference: req.body.courierReference ?? null });
  await audit(req, 'order.status_change', 'vendor_order', sub.id, before, { status: req.body.status, reason: req.body.reason ?? null });
  res.json(await adminOrderView(o.id));
}));

const cancelBody = z.object({ reason: z.string().trim().min(3, 'Give a reason.').max(500), subOrders: z.array(z.string().min(1).max(60)).min(1).optional() });

r.post('/orders/:id/cancel', perm('orders.manage'), validate(cancelBody), asyncHandler(async (req, res) => {
  const o = await loadOrder(String(req.params.id));
  const subOrderIds = req.body.subOrders?.map((x: string) => {
    const s = o.subOrders.find((y) => y.id === x || y.subOrderNumber === x);
    if (!s) throw unprocessable('Unknown parcel.', { fields: { subOrders: `${x} is not part of this order.` } });
    return s.id;
  });
  await cancelOrder(o.id, { subOrderIds, reason: req.body.reason, actor: actorFrom(req, 'ADMIN') });
  await audit(req, 'order.cancel', 'order', o.id, { status: o.status }, { subOrderIds: subOrderIds ?? 'all', reason: req.body.reason });
  res.json(await adminOrderView(o.id));
}));

// ───────────────────────────── payments and refunds
const paymentList = z.object({ status: z.enum(['PENDING', 'COMPLETE', 'FAILED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED']).optional(), q: z.string().trim().max(100).optional(), ...page });

const paymentView = (p: Prisma.PaymentGetPayload<{ include: { order: { select: { orderNumber: true } } } }>) => ({
  id: p.id, reference: p.reference, providerPaymentId: p.providerPaymentId, orderNumber: p.order.orderNumber, provider: p.provider, mode: p.mode,
  amount: num(p.amount), amountRefunded: num(p.amountRefunded), feeAmount: num(p.feeAmount), status: p.status, paymentMethod: p.paymentMethod,
  failureReason: p.failureReason, verifiedAt: p.verifiedAt?.toISOString() ?? null, createdAt: p.createdAt.toISOString(),
});

const refundView = (x: { id: string; reference: string; amount: unknown; reason: string; status: string; providerReference: string | null; failureReason: string | null; createdAt: Date; completedAt: Date | null; vendorOrderId: string | null }) => ({
  id: x.id, reference: x.reference, amount: num(x.amount), reason: x.reason, status: x.status, providerReference: x.providerReference,
  failureReason: x.failureReason, vendorOrderId: x.vendorOrderId, createdAt: x.createdAt.toISOString(), completedAt: x.completedAt?.toISOString() ?? null,
});

r.get('/payments', perm('payments.read'), validate(paymentList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof paymentList>;
  const where: Prisma.PaymentWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.q ? { OR: [{ reference: { contains: q.q, mode: 'insensitive' } }, { providerPaymentId: { contains: q.q } }, { order: { orderNumber: { contains: q.q, mode: 'insensitive' } } }] } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({ where, include: { order: { select: { orderNumber: true } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map(paymentView), total, q.page, q.pageSize));
}));

async function adminPaymentView(id: string) {
  const p = await prisma.payment.findFirst({
    where: isUuid(id) ? { id } : { reference: id },
    include: { order: { select: { orderNumber: true } }, notifications: { orderBy: { createdAt: 'asc' } }, refunds: { orderBy: { createdAt: 'asc' } } },
  });
  if (!p) throw notFound('Payment');
  return {
    ...paymentView(p),
    notifications: p.notifications.map((n) => ({ id: n.id, providerPaymentId: n.providerPaymentId, paymentStatus: n.paymentStatus, result: n.result, reason: n.reason, sourceIp: n.sourceIp, simulated: n.simulated, payload: n.payload, createdAt: n.createdAt.toISOString() })),
    refunds: p.refunds.map(refundView),
  };
}

r.get('/payments/:id', perm('payments.read'), asyncHandler(async (req, res) => {
  res.json(await adminPaymentView(String(req.params.id)));
}));

const refundBody = z.object({ amount: z.coerce.number().positive('Enter an amount above zero.'), reason: z.string().trim().min(3, 'Give a reason.').max(500), subOrder: z.string().max(60).optional() });

/** Refunds part or all of a completed payment through PayFast (mock in development). */
r.post('/payments/:id/refunds', perm('payments.refund'), validate(refundBody), asyncHandler(async (req, res) => {
  const p = await prisma.payment.findFirst({ where: isUuid(String(req.params.id)) ? { id: String(req.params.id) } : { reference: String(req.params.id) }, include: { order: { include: { subOrders: true } } } });
  if (!p) throw notFound('Payment');
  if (!['COMPLETE', 'PARTIALLY_REFUNDED'].includes(p.status)) throw conflict('Only a completed payment can be refunded.');
  let vendorOrderId: string | null = null;
  if (req.body.subOrder) {
    const s = p.order.subOrders.find((x) => x.id === req.body.subOrder || x.subOrderNumber === req.body.subOrder);
    if (!s) throw unprocessable('Unknown parcel.', { fields: { subOrder: 'Not part of this order.' } });
    vendorOrderId = s.id;
  }
  const refund = await prisma.$transaction(async (tx) => {
    const rf = await createRefund(tx, { orderId: p.orderId, paymentId: p.id, vendorOrderId, amountCents: toCents(req.body.amount), reason: req.body.reason, actor: actorFrom(req, 'ADMIN') });
    await audit(req, 'payment.refund', 'payment', p.id, { amountRefunded: num(p.amountRefunded) }, { refund: rf.reference, amount: req.body.amount, reason: req.body.reason }, tx);
    return rf;
  });
  const done = await processRefund(refund.id);
  res.status(201).json(refundView(done));
}));

/** Sends a FAILED refund to PayFast again. */
r.post('/refunds/:id/retry', perm('payments.refund'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const rf = await prisma.refund.findUnique({ where: { id: String(req.params.id) } });
  if (!rf) throw notFound('Refund');
  if (rf.status !== 'FAILED') throw conflict('Only a failed refund can be retried.');
  await audit(req, 'payment.refund_retry', 'refund', rf.id, { status: rf.status }, { status: 'PENDING' });
  res.json(refundView(await processRefund(rf.id)));
}));

// ───────────────────────────── coupons
r.get('/coupons', perm('promotions.manage'), asyncHandler(async (_req, res) => {
  const rows = await prisma.coupon.findMany({ include: { vendor: { select: { slug: true, businessName: true } } }, orderBy: { createdAt: 'desc' } });
  res.json({ items: rows.map(couponView) });
}));

r.post('/coupons', perm('promotions.manage'), validate(couponSchema), asyncHandler(async (req, res) => {
  const data = await couponData(req.body);
  if (await prisma.coupon.findUnique({ where: { code: data.code } })) throw conflict('A coupon with this code already exists.');
  const c = await prisma.$transaction(async (tx) => {
    const created = await tx.coupon.create({ data: { ...data, createdById: req.user!.id }, include: { vendor: { select: { slug: true, businessName: true } } } });
    await audit(req, 'coupon.create', 'coupon', created.id, null, couponView(created), tx);
    return created;
  });
  res.status(201).json(couponView(c));
}));

r.put('/coupons/:id', perm('promotions.manage'), validate(idParam, 'params'), validate(couponSchema), asyncHandler(async (req, res) => {
  const prev = await prisma.coupon.findUnique({ where: { id: String(req.params.id) }, include: { vendor: { select: { slug: true, businessName: true } } } });
  if (!prev) throw notFound('Coupon');
  const data = await couponData(req.body);
  if (data.code !== prev.code && (await prisma.coupon.findUnique({ where: { code: data.code } }))) throw conflict('A coupon with this code already exists.');
  if (data.usageLimit != null && data.usageLimit < prev.usedCount) throw unprocessable('Please check the highlighted fields.', { fields: { usageLimit: `Already used ${prev.usedCount} times.` } });
  const c = await prisma.$transaction(async (tx) => {
    const updated = await tx.coupon.update({ where: { id: prev.id }, data, include: { vendor: { select: { slug: true, businessName: true } } } });
    await audit(req, 'coupon.update', 'coupon', prev.id, couponView(prev), couponView(updated), tx);
    return updated;
  });
  res.json(couponView(c));
}));

/** Coupons are never deleted (orders refer to them); this switches one off. */
r.delete('/coupons/:id', perm('promotions.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const prev = await prisma.coupon.findUnique({ where: { id: String(req.params.id) } });
  if (!prev) throw notFound('Coupon');
  await prisma.$transaction(async (tx) => {
    await tx.coupon.update({ where: { id: prev.id }, data: { active: false } });
    await audit(req, 'coupon.deactivate', 'coupon', prev.id, { active: prev.active }, { active: false }, tx);
  });
  res.status(204).end();
}));

/** Switches a coupon on again (the dates and limits must still allow it; the list shows if it is expired). */
r.post('/coupons/:id/activate', perm('promotions.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const prev = await prisma.coupon.findUnique({ where: { id: String(req.params.id) }, include: { vendor: { select: { slug: true, businessName: true } } } });
  if (!prev) throw notFound('Coupon');
  const c = await prisma.$transaction(async (tx) => {
    const updated = await tx.coupon.update({ where: { id: prev.id }, data: { active: true }, include: { vendor: { select: { slug: true, businessName: true } } } });
    await audit(req, 'coupon.activate', 'coupon', prev.id, { active: prev.active }, { active: true }, tx);
    return updated;
  });
  res.json(couponView(c));
}));

// ───────────────────────────── promotions
r.get('/promotions', perm('promotions.manage'), asyncHandler(async (_req, res) => {
  res.json({ items: (await prisma.promotion.findMany({ include: promotionInclude, orderBy: { startsAt: 'desc' } })).map(promotionView) });
}));

r.post('/promotions', perm('promotions.manage'), validate(promotionSchema), asyncHandler(async (req, res) => {
  const p = await savePromotion(req.body, { createdById: req.user!.id });
  await audit(req, 'promotion.create', 'promotion', p.id, null, promotionView(p));
  res.status(201).json(promotionView(p));
}));

r.put('/promotions/:id', perm('promotions.manage'), validate(idParam, 'params'), validate(promotionSchema), asyncHandler(async (req, res) => {
  const prev = await prisma.promotion.findUnique({ where: { id: String(req.params.id) }, include: promotionInclude });
  if (!prev) throw notFound('Promotion');
  // A vendor's own promotion stays the vendor's (and vendor-funded) when an admin edits it.
  const p = await savePromotion(req.body, { createdById: req.user!.id, id: prev.id, vendorId: prev.vendorId ?? undefined });
  await audit(req, 'promotion.update', 'promotion', prev.id, promotionView(prev), promotionView(p));
  res.json(promotionView(p));
}));

r.delete('/promotions/:id', perm('promotions.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const prev = await prisma.promotion.findUnique({ where: { id: String(req.params.id) } });
  if (!prev) throw notFound('Promotion');
  await prisma.$transaction(async (tx) => {
    await tx.promotion.update({ where: { id: prev.id }, data: { active: false } });
    await audit(req, 'promotion.deactivate', 'promotion', prev.id, { active: prev.active }, { active: false }, tx);
  });
  res.status(204).end();
}));

r.post('/promotions/:id/activate', perm('promotions.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const prev = await prisma.promotion.findUnique({ where: { id: String(req.params.id) } });
  if (!prev) throw notFound('Promotion');
  const p = await prisma.$transaction(async (tx) => {
    const updated = await tx.promotion.update({ where: { id: prev.id }, data: { active: true }, include: promotionInclude });
    await audit(req, 'promotion.activate', 'promotion', prev.id, { active: prev.active }, { active: true }, tx);
    return updated;
  });
  res.json(promotionView(p));
}));

// ───────────────────────────── reviews
const reviewList = z.object({ status: z.enum(['PENDING', 'PUBLISHED', 'REJECTED']).default('PENDING'), ...page });

r.get('/reviews', perm('reviews.moderate'), validate(reviewList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof reviewList>;
  const where = { status: q.status };
  const [total, rows] = await Promise.all([
    prisma.productReview.count({ where }),
    prisma.productReview.findMany({ where, include: { product: { select: { slug: true, name: true, vendor: { select: { businessName: true } } } }, user: { select: { email: true, firstName: true, lastName: true } } }, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map((x) => ({
    id: x.id, productId: x.product.slug, productName: x.product.name, vendorName: x.product.vendor.businessName, rating: x.rating, title: x.title, body: x.body,
    status: x.status, moderationNote: x.moderationNote, author: { name: `${x.user.firstName} ${x.user.lastName}`.trim(), email: x.user.email },
    verifiedPurchase: true, createdAt: x.createdAt.toISOString(), moderatedAt: x.moderatedAt?.toISOString() ?? null,
  })), total, q.page, q.pageSize));
}));

const moderateBody = z.object({ status: z.enum(['PUBLISHED', 'REJECTED']), note: z.string().trim().max(500).optional() })
  .refine((b) => b.status === 'PUBLISHED' || b.note, { message: 'Give a reason. The customer sees it.', path: ['note'] });

/** Publishes or rejects a review and recalculates the product's rating from all published reviews. */
r.patch('/reviews/:id', perm('reviews.moderate'), validate(idParam, 'params'), validate(moderateBody), asyncHandler(async (req, res) => {
  const prev = await prisma.productReview.findUnique({ where: { id: String(req.params.id) }, include: { product: { select: { name: true, slug: true } }, user: { select: { id: true, email: true, firstName: true } } } });
  if (!prev) throw notFound('Review');
  const updated = await prisma.$transaction(async (tx) => {
    const x = await tx.productReview.update({ where: { id: prev.id }, data: { status: req.body.status, moderationNote: req.body.note ?? null, moderatedById: req.user!.id, moderatedAt: new Date() } });
    await recalcProductRatings(tx, [prev.productId]);
    await audit(req, `review.${req.body.status === 'PUBLISHED' ? 'publish' : 'reject'}`, 'review', prev.id, { status: prev.status }, { status: x.status, note: x.moderationNote }, tx);
    return x;
  });
  if (prev.status !== updated.status) {
    await notify(updated.status === 'PUBLISHED' ? 'review.published' : 'review.rejected', { userId: prev.user.id, email: prev.user.email }, { firstName: prev.user.firstName, productName: prev.product.name, reason: updated.moderationNote ?? '' }, `/product/${prev.product.slug}`);
  }
  res.json({ id: updated.id, status: updated.status, moderationNote: updated.moderationNote, moderatedAt: updated.moderatedAt?.toISOString() ?? null });
}));

// ───────────────────────────── support tickets
const ticketList = z.object({ status: z.enum(['OPEN', 'AWAITING_CUSTOMER', 'CLOSED']).optional(), q: z.string().trim().max(100).optional(), ...page });

r.get('/support/tickets', perm('support.manage'), validate(ticketList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof ticketList>;
  const where: Prisma.SupportTicketWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.q ? { OR: [{ reference: { contains: q.q, mode: 'insensitive' } }, { subject: { contains: q.q, mode: 'insensitive' } }, { user: { email: { contains: q.q, mode: 'insensitive' } } }, { order: { orderNumber: { contains: q.q, mode: 'insensitive' } } }] } : {}),
  };
  const [total, rows, counts] = await Promise.all([
    prisma.supportTicket.count({ where }),
    prisma.supportTicket.findMany({ where, include: { user: { select: { email: true, firstName: true, lastName: true } }, order: { select: { orderNumber: true } }, _count: { select: { messages: true } } }, orderBy: { updatedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.supportTicket.groupBy({ by: ['status'], _count: true }),
  ]);
  res.json({
    ...pageOf(rows.map((t) => ({
      id: t.id, reference: t.reference, subject: t.subject, category: t.category, status: t.status, orderNumber: t.order?.orderNumber ?? null,
      customer: { name: `${t.user.firstName} ${t.user.lastName}`.trim(), email: t.user.email }, messageCount: t._count.messages,
      createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(), closedAt: t.closedAt?.toISOString() ?? null,
    })), total, q.page, q.pageSize),
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
  });
}));

async function loadTicket(ref: string) {
  const t = await prisma.supportTicket.findFirst({
    where: isUuid(ref) ? { id: ref } : { reference: ref.toUpperCase() },
    include: { user: { select: { id: true, email: true, firstName: true, lastName: true } }, order: { select: { orderNumber: true } }, messages: { orderBy: { createdAt: 'asc' }, include: { author: { select: { firstName: true, lastName: true } } } } },
  });
  if (!t) throw notFound('Ticket');
  return t;
}

const adminTicketView = (t: Awaited<ReturnType<typeof loadTicket>>) => ({
  id: t.id, reference: t.reference, subject: t.subject, category: t.category, status: t.status, orderNumber: t.order?.orderNumber ?? null,
  customer: { id: t.user.id, name: `${t.user.firstName} ${t.user.lastName}`.trim(), email: t.user.email },
  createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(), closedAt: t.closedAt?.toISOString() ?? null,
  messages: t.messages.map((m) => ({ id: m.id, from: m.authorType, author: m.author ? `${m.author.firstName} ${m.author.lastName}`.trim() : null, body: m.body, createdAt: m.createdAt.toISOString() })),
});

r.get('/support/tickets/:ref', perm('support.manage'), asyncHandler(async (req, res) => {
  res.json(adminTicketView(await loadTicket(String(req.params.ref))));
}));

const replyBody = z.object({ body: z.string().trim().min(1, 'Write a reply.').max(5000), close: z.boolean().default(false) });

r.post('/support/tickets/:ref/reply', perm('support.manage'), validate(replyBody), asyncHandler(async (req, res) => {
  const t = await loadTicket(String(req.params.ref));
  if (t.status === 'CLOSED') throw conflict('This ticket is closed.');
  const close = req.body.close as boolean;
  await prisma.$transaction(async (tx) => {
    await tx.supportMessage.create({ data: { ticketId: t.id, authorId: req.user!.id, authorType: 'staff', body: req.body.body } });
    await tx.supportTicket.update({ where: { id: t.id }, data: close ? { status: 'CLOSED', closedAt: new Date(), closedById: req.user!.id } : { status: 'AWAITING_CUSTOMER' } });
    await audit(req, close ? 'support.reply_close' : 'support.reply', 'support_ticket', t.id, { status: t.status }, { status: close ? 'CLOSED' : 'AWAITING_CUSTOMER' }, tx);
  });
  const vars = { firstName: t.user.firstName, reference: t.reference, subject: t.subject, message: String(req.body.body).slice(0, 300), ticketLink: `${env.APP_URL}/account/tickets/${t.reference}` };
  await notify(close ? 'support.closed' : 'support.reply', { userId: t.user.id, email: t.user.email }, vars, `/account/tickets/${t.reference}`);
  res.json(adminTicketView(await loadTicket(t.id)));
}));

r.post('/support/tickets/:ref/close', perm('support.manage'), asyncHandler(async (req, res) => {
  const t = await loadTicket(String(req.params.ref));
  if (t.status === 'CLOSED') throw conflict('This ticket is already closed.');
  await prisma.$transaction(async (tx) => {
    await tx.supportTicket.update({ where: { id: t.id }, data: { status: 'CLOSED', closedAt: new Date(), closedById: req.user!.id } });
    await audit(req, 'support.close', 'support_ticket', t.id, { status: t.status }, { status: 'CLOSED' }, tx);
  });
  await notify('support.closed', { userId: t.user.id, email: t.user.email }, { firstName: t.user.firstName, reference: t.reference, subject: t.subject }, `/account/tickets/${t.reference}`);
  res.json(adminTicketView(await loadTicket(t.id)));
}));

// ───────────────────────────── notification templates
const templateView = (t: { key: string; name: string; description: string | null; subject: string; body: string; sendEmail: boolean; sendInApp: boolean; sendSms: boolean; smsBody: string | null; active: boolean; variables: string[]; updatedAt: Date }) => ({
  key: t.key, name: t.name, description: t.description, subject: t.subject, body: t.body, sendEmail: t.sendEmail, sendInApp: t.sendInApp, sendSms: t.sendSms, smsBody: t.smsBody, active: t.active, variables: t.variables, updatedAt: t.updatedAt.toISOString(),
});

r.get('/notification-templates', perm('notifications.manage'), asyncHandler(async (_req, res) => {
  res.json({ items: (await prisma.notificationTemplate.findMany({ orderBy: { key: 'asc' } })).map(templateView) });
}));

const templateBody = z.object({
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(10_000),
  sendEmail: z.boolean(),
  sendInApp: z.boolean(),
  sendSms: z.boolean().optional(),
  smsBody: z.string().trim().max(480).nullable().optional(),
  active: z.boolean(),
});

r.put('/notification-templates/:key', perm('notifications.manage'), validate(templateBody), asyncHandler(async (req, res) => {
  const prev = await prisma.notificationTemplate.findUnique({ where: { key: String(req.params.key) } });
  if (!prev) throw notFound('Template');
  // Only the placeholders listed for the template can be filled; flag any other {{name}}.
  const used = [...`${req.body.subject} ${req.body.body}`.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);
  used.push(...[...(req.body.smsBody ?? '').matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m: RegExpMatchArray) => m[1]));
  const unknown = [...new Set(used.filter((u) => !prev.variables.includes(u)))];
  if (unknown.length) throw unprocessable(`Unknown placeholder: ${unknown.map((u) => `{{${u}}}`).join(', ')}.`, { fields: { body: `Use only: ${prev.variables.map((v) => `{{${v}}}`).join(', ')}` } });
  const t = await prisma.$transaction(async (tx) => {
    const x = await tx.notificationTemplate.update({ where: { key: prev.key }, data: { ...req.body, updatedById: req.user!.id } });
    await audit(req, 'notification_template.update', 'notification_template', null, templateView(prev), templateView(x), tx);
    return x;
  });
  res.json(templateView(t));
}));

/** Shows a template filled with sample values, so admins can check the wording before saving. */
r.post('/notification-templates/:key/preview', perm('notifications.manage'), validate(templateBody.partial()), asyncHandler(async (req, res) => {
  const t = await prisma.notificationTemplate.findUnique({ where: { key: String(req.params.key) } });
  if (!t) throw notFound('Template');
  const sample = Object.fromEntries(t.variables.map((v) => [v, `[${v}]`]));
  res.json({ subject: render(req.body.subject ?? t.subject, sample), body: render(req.body.body ?? t.body, sample) });
}));

// ───────────────────────────── Retail Points
const retailPointBody = z.object({
  code: z.string().trim().min(2).max(20).regex(/^[A-Za-z0-9-]+$/, 'Letters, numbers and - only.'),
  name: z.string().trim().min(2).max(120),
  province: z.string().trim().min(2).max(40),
  address: z.string().trim().min(3).max(200),
  suburb: z.string().trim().max(80).nullish(),
  city: z.string().trim().min(2).max(80),
  postalCode: z.string().trim().regex(/^\d{4}$/, 'Four digits.').nullish(),
  phone: z.string().trim().max(30).nullish(),
  openingHours: z.string().trim().max(200).nullish(),
  latitude: z.coerce.number().min(-90).max(90).nullish(),
  longitude: z.coerce.number().min(-180).max(180).nullish(),
  active: z.boolean().default(true),
});

async function retailPointData(b: z.infer<typeof retailPointBody>) {
  const province = await prisma.province.findFirst({ where: { OR: [{ code: b.province.toUpperCase() }, { name: { equals: b.province, mode: 'insensitive' } }] } });
  if (!province) throw unprocessable('Please check the highlighted fields.', { fields: { province: 'Unknown province.' } });
  return {
    code: b.code.toUpperCase(), name: b.name, provinceId: province.id, address: b.address, suburb: b.suburb ?? null, city: b.city, postalCode: b.postalCode ?? null,
    phone: b.phone ?? null, openingHours: b.openingHours ?? null, latitude: b.latitude ?? null, longitude: b.longitude ?? null, active: b.active,
  };
}

r.get('/retail-points', perm('retailpoints.manage'), asyncHandler(async (_req, res) => {
  const rows = await prisma.retailPoint.findMany({ include: { province: true }, orderBy: [{ province: { name: 'asc' } }, { name: 'asc' }] });
  res.json({ items: rows.map(retailPointPublic) });
}));

r.post('/retail-points', perm('retailpoints.manage'), validate(retailPointBody), asyncHandler(async (req, res) => {
  const data = await retailPointData(req.body);
  if (await prisma.retailPoint.findUnique({ where: { code: data.code } })) throw conflict('A Retail Point with this code already exists.');
  const rp = await prisma.$transaction(async (tx) => {
    const x = await tx.retailPoint.create({ data, include: { province: true } });
    await audit(req, 'retail_point.create', 'retail_point', x.id, null, retailPointPublic(x), tx);
    return x;
  });
  res.status(201).json(retailPointPublic(rp));
}));

r.put('/retail-points/:id', perm('retailpoints.manage'), validate(idParam, 'params'), validate(retailPointBody), asyncHandler(async (req, res) => {
  const prev = await prisma.retailPoint.findUnique({ where: { id: String(req.params.id) }, include: { province: true } });
  if (!prev) throw notFound('Retail Point');
  const data = await retailPointData(req.body);
  if (data.code !== prev.code && (await prisma.retailPoint.findUnique({ where: { code: data.code } }))) throw conflict('A Retail Point with this code already exists.');
  const rp = await prisma.$transaction(async (tx) => {
    const x = await tx.retailPoint.update({ where: { id: prev.id }, data, include: { province: true } });
    await audit(req, 'retail_point.update', 'retail_point', x.id, retailPointPublic(prev), retailPointPublic(x), tx);
    return x;
  });
  res.json(retailPointPublic(rp));
}));

// ───────────────────────────── sales report
r.get('/reports/sales', perm('reports.read'), validate(salesQuery, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof salesQuery>;
  const report = await salesReport(q);
  if (q.format === 'csv') {
    res.type('text/csv').setHeader('Content-Disposition', 'attachment; filename="martify-sales.csv"');
    res.send(salesCsv(report));
    return;
  }
  res.json(report);
}));

// ───────────────────────────── data deletion requests
const deletionList = z.object({ status: z.enum(['PENDING', 'COMPLETED', 'CANCELLED', 'REJECTED']).optional(), ...page });

const deletionView = (d: { id: string; email: string; reason: string | null; status: string; processAfter: Date; processedAt: Date | null; outcome: string | null; createdAt: Date; userId: string | null }) => ({
  id: d.id, userId: d.userId, email: d.email, reason: d.reason, status: d.status, processAfter: d.processAfter.toISOString(),
  processedAt: d.processedAt?.toISOString() ?? null, outcome: d.outcome, createdAt: d.createdAt.toISOString(),
});

r.get('/privacy/deletion-requests', perm('privacy.manage'), validate(deletionList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof deletionList>;
  const where = q.status ? { status: q.status } : {};
  const [total, rows] = await Promise.all([
    prisma.dataDeletionRequest.count({ where }),
    prisma.dataDeletionRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map(deletionView), total, q.page, q.pageSize));
}));

/** Processes a pending request now instead of waiting for the grace period. */
r.post('/privacy/deletion-requests/:id/process', perm('privacy.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const d = await prisma.dataDeletionRequest.findUnique({ where: { id: String(req.params.id) } });
  if (!d) throw notFound('Request');
  if (d.status !== 'PENDING') throw conflict('This request has already been handled.');
  await processDeletion(d.id, req);
  res.json(deletionView(await prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: d.id } })));
}));

const rejectBody = z.object({ reason: z.string().trim().min(3, 'Give a reason.').max(500) });

r.post('/privacy/deletion-requests/:id/reject', perm('privacy.manage'), validate(idParam, 'params'), validate(rejectBody), asyncHandler(async (req, res) => {
  const d = await prisma.dataDeletionRequest.findUnique({ where: { id: String(req.params.id) } });
  if (!d) throw notFound('Request');
  if (d.status !== 'PENDING') throw conflict('This request has already been handled.');
  const x = await prisma.$transaction(async (tx) => {
    const u = await tx.dataDeletionRequest.update({ where: { id: d.id }, data: { status: 'REJECTED', processedAt: new Date(), outcome: req.body.reason } });
    await audit(req, 'privacy.deletion_rejected', 'data_deletion_request', d.id, { status: d.status }, { status: 'REJECTED', reason: req.body.reason }, tx);
    return u;
  });
  res.json(deletionView(x));
}));
