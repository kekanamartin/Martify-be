import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { notify } from '../../services/notifications';
import { cancelOrder } from './orders';
import { findInvoice, invoiceView, renderInvoicePdf } from './invoices';
import { exportUserData, walletBeforeDeletion } from './privacy';
import { rand } from './common';
import { DELIVERED_STATUSES, ORDER_GROUPS, PAID_STATUSES, STATUS_ORDER } from './status';
import { actorFrom, customerFor, newTicketReference, wasPaid } from './common';
import { orderDetailView, orderInclude, orderListInclude, orderSummaryView } from './views';
import type { OrderStatus } from '@prisma/client';

/** The signed-in customer's own orders, invoices, support tickets, reviews and data tools. */
const r = secureRouter('/account');
const self = perm('account.self');
const orderParam = z.object({ orderNumber: z.string().min(5).max(40) });

const listQuery = z.object({
  status: z.enum(STATUS_ORDER as [OrderStatus, ...OrderStatus[]]).optional(),
  group: z.enum(['active', 'awaiting_payment', 'delivered', 'cancelled']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(10),
});

r.get('/orders', self, validate(listQuery, 'query'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const q = req.query as unknown as z.infer<typeof listQuery>;
  const where = { customerId: c.id, ...(q.status ? { status: q.status } : q.group ? { status: { in: ORDER_GROUPS[q.group] } } : {}) };
  const countOf = (group: keyof typeof ORDER_GROUPS) => prisma.order.count({ where: { customerId: c.id, status: { in: ORDER_GROUPS[group] } } });
  const [total, rows, all, active, awaitingPayment, delivered, cancelled] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({ where, include: orderListInclude, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.order.count({ where: { customerId: c.id } }),
    countOf('active'), countOf('awaiting_payment'), countOf('delivered'), countOf('cancelled'),
  ]);
  res.json({ ...pageOf(rows.map(orderSummaryView), total, q.page, q.pageSize), counts: { all, active, awaitingPayment, delivered, cancelled } });
}));

async function ownOrder(userId: string, orderNumber: string) {
  const c = await customerFor(userId);
  // Ownership is part of the query: another customer's order number is simply "not found".
  const o = await prisma.order.findFirst({ where: { orderNumber, customerId: c.id }, include: orderInclude });
  if (!o) throw notFound('Order');
  return o;
}

r.get('/orders/:orderNumber', self, validate(orderParam, 'params'), asyncHandler(async (req, res) => {
  res.json(orderDetailView(await ownOrder(req.user!.id, String(req.params.orderNumber))));
}));

/** Lightweight status for the payment result page (polls until the ITN has been processed). */
r.get('/orders/:orderNumber/payment-status', self, validate(orderParam, 'params'), asyncHandler(async (req, res) => {
  const o = await ownOrder(req.user!.id, String(req.params.orderNumber));
  const last = o.payments[o.payments.length - 1];
  res.json({ orderNumber: o.orderNumber, paymentState: o.paymentState, status: o.status, payment: last ? { reference: last.reference, status: last.status } : null, payBy: wasPaid(o.paymentState) ? null : (o.reservationExpiresAt?.toISOString() ?? null) });
}));

const cancelSchema = z.object({
  reason: z.string().trim().min(3, 'Tell us why you are cancelling.').max(300),
  /** Sub-order ids or numbers; leave out to cancel everything that can still be cancelled. */
  parcels: z.array(z.string().min(1).max(60)).max(20).optional(),
});

/** Customer cancellation until packing starts. Paid parcels are refunded to the original payment method. */
r.post('/orders/:orderNumber/cancel', self, validate(orderParam, 'params'), validate(cancelSchema), asyncHandler(async (req, res) => {
  const o = await ownOrder(req.user!.id, String(req.params.orderNumber));
  const result = await cancelOrder(o.id, { subOrderIds: req.body.parcels, reason: req.body.reason, actor: actorFrom(req, 'CUSTOMER'), byCustomer: true });
  res.json({ ...result, order: orderDetailView(await ownOrder(req.user!.id, o.orderNumber)) });
}));

// ───────────────────────────── invoices
r.get('/invoices', self, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const rows = await prisma.invoice.findMany({ where: { order: { customerId: c.id } }, orderBy: { issuedAt: 'desc' } });
  res.json({ items: rows.map(invoiceView) });
}));

r.get('/invoices/:id/pdf', self, validate(z.object({ id: z.string().min(3).max(60) }), 'params'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const inv = await findInvoice(String(req.params.id));
  if (!inv || inv.order.customerId !== c.id) throw notFound('Invoice');
  res.type('application/pdf').setHeader('Content-Disposition', `attachment; filename="${inv.invoiceNumber}.pdf"`);
  res.send(renderInvoicePdf(inv));
}));

// ───────────────────────────── support tickets
const ticketSchema = z.object({
  subject: z.string().trim().min(3, 'Add a short subject.').max(140),
  category: z.string().trim().min(2).max(60),
  orderNumber: z.string().trim().max(40).optional(),
  message: z.string().trim().min(10, 'Tell us a little more (10 characters or more).').max(5000),
});

const ticketView = (t: { id: string; reference: string; subject: string; category: string; status: string; createdAt: Date; updatedAt: Date; closedAt: Date | null; order?: { orderNumber: string } | null }) => ({
  id: t.id, reference: t.reference, subject: t.subject, category: t.category, status: t.status, orderNumber: t.order?.orderNumber ?? null,
  createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(), closedAt: t.closedAt?.toISOString() ?? null,
});

r.get('/tickets', self, asyncHandler(async (req, res) => {
  const rows = await prisma.supportTicket.findMany({ where: { userId: req.user!.id }, include: { order: { select: { orderNumber: true } } }, orderBy: { updatedAt: 'desc' } });
  res.json({ items: rows.map(ticketView) });
}));

r.post('/tickets', self, validate(ticketSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof ticketSchema>;
  const cats = (await getSettings(['support.ticket_categories']))['support.ticket_categories'] as string[] | undefined;
  if (cats?.length && !cats.includes(b.category)) throw unprocessable('Choose one of the listed topics.', { fields: { category: `One of: ${cats.join(', ')}` } });
  let orderId: string | null = null;
  if (b.orderNumber) {
    const c = await customerFor(req.user!.id);
    const o = await prisma.order.findFirst({ where: { orderNumber: b.orderNumber.toUpperCase(), customerId: c.id } });
    if (!o) throw unprocessable('We could not find that order on your account.', { fields: { orderNumber: 'Not one of your orders.' } });
    orderId = o.id;
  }
  const t = await prisma.supportTicket.create({
    data: { reference: newTicketReference(), userId: req.user!.id, orderId, subject: b.subject, category: b.category, messages: { create: { authorId: req.user!.id, authorType: 'customer', body: b.message } } },
    include: { order: { select: { orderNumber: true } } },
  });
  res.status(201).json(ticketView(t));
}));

async function ownTicket(userId: string, ref: string) {
  const t = await prisma.supportTicket.findFirst({
    where: { reference: ref.toUpperCase(), userId },
    include: { order: { select: { orderNumber: true } }, messages: { orderBy: { createdAt: 'asc' }, include: { author: { select: { firstName: true } } } } },
  });
  if (!t) throw notFound('Ticket');
  return t;
}

const ticketDetail = (t: Awaited<ReturnType<typeof ownTicket>>) => ({
  ...ticketView(t),
  messages: t.messages.map((m) => ({ id: m.id, from: m.authorType, author: m.authorType === 'staff' ? 'Martify Support' : (m.author?.firstName ?? 'You'), body: m.body, createdAt: m.createdAt.toISOString() })),
});

r.get('/tickets/:reference', self, validate(z.object({ reference: z.string().min(4).max(20) }), 'params'), asyncHandler(async (req, res) => {
  res.json(ticketDetail(await ownTicket(req.user!.id, String(req.params.reference))));
}));

r.post('/tickets/:reference/messages', self, validate(z.object({ reference: z.string().min(4).max(20) }), 'params'), validate(z.object({ message: z.string().trim().min(1).max(5000) })), asyncHandler(async (req, res) => {
  const t = await ownTicket(req.user!.id, String(req.params.reference));
  if (t.status === 'CLOSED') throw conflict('This ticket is closed. Open a new ticket if you need more help.');
  await prisma.$transaction([
    prisma.supportMessage.create({ data: { ticketId: t.id, authorId: req.user!.id, authorType: 'customer', body: req.body.message } }),
    prisma.supportTicket.update({ where: { id: t.id }, data: { status: 'OPEN' } }),
  ]);
  res.status(201).json(ticketDetail(await ownTicket(req.user!.id, t.reference)));
}));

// ───────────────────────────── reviews
r.get('/reviews', self, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const [mine, deliveredItems] = await Promise.all([
    prisma.productReview.findMany({ where: { userId: req.user!.id }, include: { product: { select: { slug: true, name: true } } }, orderBy: { createdAt: 'desc' } }),
    prisma.orderItem.findMany({
      where: { order: { customerId: c.id }, vendorOrder: { status: { in: DELIVERED_STATUSES } }, review: null },
      include: { product: { select: { slug: true } }, order: { select: { orderNumber: true } } },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  res.json({
    items: mine.map((v) => ({ id: v.id, productId: v.product.slug, productName: v.product.name, rating: v.rating, title: v.title, body: v.body, status: v.status, moderationNote: v.status === 'REJECTED' ? v.moderationNote : null, createdAt: v.createdAt.toISOString() })),
    awaitingReview: deliveredItems.filter((i) => i.cancelledQty < i.quantity).map((i) => ({ orderItemId: i.id, orderNumber: i.order.orderNumber, productId: i.product.slug, name: i.name, image: i.imageUrl })),
  });
}));

const reviewSchema = z.object({
  orderItemId: z.string().uuid(),
  rating: z.coerce.number().int().min(1, 'Choose 1 to 5 stars.').max(5, 'Choose 1 to 5 stars.'),
  title: z.string().trim().min(2, 'Add a short title.').max(120),
  body: z.string().trim().min(10, 'Tell other shoppers a little more (10 characters or more).').max(3000),
});

/** Reviews only from the buyer of a delivered item (one per order line); published after moderation. */
r.post('/reviews', self, validate(reviewSchema), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const b = req.body as z.infer<typeof reviewSchema>;
  const item = await prisma.orderItem.findFirst({ where: { id: b.orderItemId, order: { customerId: c.id } }, include: { vendorOrder: true, review: true } });
  if (!item) throw forbidden('You can only review products you bought.');
  if (!DELIVERED_STATUSES.includes(item.vendorOrder.status)) throw forbidden('You can review this product once it has been delivered or collected.');
  if (item.cancelledQty >= item.quantity) throw forbidden('This item was cancelled, so it cannot be reviewed.');
  if (item.review) throw conflict('You have already reviewed this item.');
  const review = await prisma.productReview.create({ data: { productId: item.productId, userId: req.user!.id, orderItemId: item.id, rating: b.rating, title: b.title, body: b.body } });
  res.status(201).json({ id: review.id, status: review.status, rating: review.rating, title: review.title, body: review.body, createdAt: review.createdAt.toISOString() });
}));

// ───────────────────────────── data tools (POPIA)
r.get('/data-export', self, asyncHandler(async (req, res) => {
  const data = await exportUserData(req.user!.id);
  res.setHeader('Content-Disposition', `attachment; filename="martify-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(data);
}));

r.get('/delete-request', self, asyncHandler(async (req, res) => {
  const d = await prisma.dataDeletionRequest.findFirst({ where: { userId: req.user!.id }, orderBy: { createdAt: 'desc' } });
  res.json({ request: d ? { id: d.id, status: d.status, processAfter: d.processAfter.toISOString(), createdAt: d.createdAt.toISOString(), outcome: d.outcome } : null, wallet: await walletBeforeDeletion(req.user!.id) });
}));

const deleteSchema = z.object({ password: z.string().min(1, 'Enter your password to confirm.'), reason: z.string().trim().max(500).optional(), acknowledgeWallet: z.boolean().optional() });

/** Asks for the account to be deleted after the grace period in settings (can be cancelled until then). */
r.post('/delete-request', self, validate(deleteSchema), asyncHandler(async (req, res) => {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (!(await bcrypt.compare(req.body.password, u.passwordHash))) throw unprocessable('That password is not correct.', { fields: { password: 'Incorrect password.' } });
  if (await prisma.dataDeletionRequest.findFirst({ where: { userId: u.id, status: 'PENDING' } })) throw conflict('You already asked for your account to be deleted.');
  const wallet = await walletBeforeDeletion(u.id);
  if (wallet.available > 0 && !req.body.acknowledgeWallet) throw unprocessable(`You still have ${rand(wallet.available)} in your Martify wallet. Wallet credit cannot be paid out as cash and is lost when the account is deleted. Spend it first, or confirm that you understand.`, { fields: { acknowledgeWallet: 'Please confirm.' } });
  const active = await prisma.vendorOrder.count({
    where: { order: { customer: { userId: u.id } }, status: { in: PAID_STATUSES.filter((s) => !DELIVERED_STATUSES.includes(s) && s !== 'REFUNDED') } },
  });
  if (active) throw conflict('You have orders that are still on their way. You can delete your account once they have been delivered or cancelled.');
  const s = await getSettings(['retention.deletion_grace_days', 'retention.financial_records_years']);
  const processAfter = new Date(Date.now() + Number(s['retention.deletion_grace_days'] ?? 7) * 86400000);
  const d = await prisma.dataDeletionRequest.create({ data: { userId: u.id, email: u.email, reason: req.body.reason ?? null, processAfter } });
  await notify('account.deletion_requested', { userId: u.id, email: u.email }, { firstName: u.firstName, processAfter: processAfter.toISOString().slice(0, 10), retentionYears: s['retention.financial_records_years'] ?? 5 });
  res.status(201).json({ request: { id: d.id, status: d.status, processAfter: d.processAfter.toISOString(), createdAt: d.createdAt.toISOString(), outcome: null } });
}));

r.delete('/delete-request', self, asyncHandler(async (req, res) => {
  const { count } = await prisma.dataDeletionRequest.updateMany({ where: { userId: req.user!.id, status: 'PENDING' }, data: { status: 'CANCELLED', processedAt: new Date(), outcome: 'Cancelled by the customer' } });
  if (!count) throw notFound('Pending deletion request');
  res.json({ cancelled: true });
}));

export default r;
