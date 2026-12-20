import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { forbidden, notFound, unprocessable } from '../../lib/errors';
import { buildRedirect } from '../commerce/payfast';
import { actorFrom, customerFor, dateRange, newTicketReference, vendorFor, YMD } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';
import { topUpLimiter } from '../../middleware/rate-limit';
import { scopeFor } from '../logistics/scope';
import { W, getWalletBalances, walletBalanceView, walletStatement } from './ledger';
import { customerWalletSummary, createTopUp, topUpView } from './wallets';
import { entryView } from './commissions';
import { settlementView } from './settlements';
import { sendExport } from '../reports/export';
import type { SheetColumn } from '../../lib/spreadsheet';

const dateQ = z.object({ from: z.string().regex(YMD).optional(), to: z.string().regex(YMD).optional(), bucket: z.enum(['AVAILABLE', 'PENDING', 'RESERVED']).default('AVAILABLE'), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) });
type DateQ = z.infer<typeof dateQ>;
const range = (q: DateQ) => { const r = dateRange(q.from, q.to); return { from: r?.gte, to: r?.lte }; };
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });

const refundRow = (r: Prisma.RefundGetPayload<{ include: { order: { select: { orderNumber: true } }; vendorOrder: { select: { subOrderNumber: true } } } }>) => ({
  id: r.id, reference: r.reference, orderNumber: r.order.orderNumber, parcel: r.vendorOrder?.subOrderNumber ?? null, amount: Number(r.amount), toWallet: Number(r.walletAmount), toOriginal: Number(r.amount) - Number(r.walletAmount),
  goods: Number(r.goodsAmount), delivery: Number(r.deliveryAmount), reason: r.reason, status: r.status, failureReason: r.failureReason, createdAt: r.createdAt.toISOString(), completedAt: r.completedAt?.toISOString() ?? null,
});
export { refundRow };
const refundInclude = { order: { select: { orderNumber: true } }, vendorOrder: { select: { subOrderNumber: true } } } as const;


const STATEMENT_COLUMNS: SheetColumn[] = [
  { key: 'date', label: 'Date', type: 'text' }, { key: 'description', label: 'What happened', type: 'text' }, { key: 'reference', label: 'Reference', type: 'text' },
  { key: 'in', label: 'Money in', type: 'money' }, { key: 'out', label: 'Money out', type: 'money' }, { key: 'balance', label: 'Balance', type: 'money' },
];
const exportQ = dateQ.pick({ from: true, to: true, bucket: true }).extend({ format: z.enum(['csv', 'xlsx']).default('csv') });
/** A statement as a download: the same lines the person sees on screen, nobody else's. */
async function sendStatement(res: import('express').Response, walletId: string | null, title: string, q: z.infer<typeof exportQ>) {
  const s = await walletStatement(walletId, { bucket: q.bucket, ...range(q as unknown as DateQ), page: 1, pageSize: 100_000 });
  const rows = s.rows.map((r) => ({ date: r.atText, description: r.description, reference: r.reference, in: toCents(r.in), out: toCents(r.out), balance: toCents(r.balance) }));
  sendExport(res, q.format, `${title} statement`, STATEMENT_COLUMNS, rows, null);
}

// ═════════════════════════════ customer wallet
export const walletRoutes = secureRouter('/wallet');
const me = perm('wallet.self');

walletRoutes.get('', me, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  res.json(await customerWalletSummary(c.id));
}));

walletRoutes.get('/statement', me, validate(dateQ, 'query'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const q = req.query as unknown as DateQ;
  const b = await getWalletBalances(W.customer(c.id));
  res.json(await walletStatement(b.id, { bucket: q.bucket, ...range(q), page: q.page, pageSize: q.pageSize }));
}));

walletRoutes.get('/statement/export', me, validate(exportQ, 'query'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  await sendStatement(res, (await getWalletBalances(W.customer(c.id))).id, 'Wallet', req.query as unknown as z.infer<typeof exportQ>);
}));

walletRoutes.get('/refunds', me, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const rows = await prisma.refund.findMany({ where: { order: { customerId: c.id } }, include: refundInclude, orderBy: { createdAt: 'desc' }, take: 100 });
  res.json({ items: rows.map(refundRow) });
}));

walletRoutes.get('/top-ups', me, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const rows = await prisma.walletTopUp.findMany({ where: { customerId: c.id }, orderBy: { createdAt: 'desc' }, take: 50 });
  res.json({ items: rows.map(topUpView) });
}));

/** Starts a top-up through PayFast. Refused while the top-up switch is off. */
walletRoutes.post('/top-ups', me, topUpLimiter, validate(z.object({ amount: z.number().positive('Enter an amount above zero.').max(1_000_000) })), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const u = req.user!;
  const top = await createTopUp(c.id, toCents(req.body.amount), { id: u.id, email: u.email });
  const redirect = buildRedirect({ reference: top.reference, orderNumber: 'TOPUP', amount: Number(top.amount), firstName: u.firstName, lastName: u.lastName, email: u.email, itemName: 'Martify wallet top-up', returnPath: '/account/wallet' });
  res.status(201).json({ topUp: topUpView(top), redirect });
}));

// ═════════════════════════════ vendor finance (own records only)
export const vendorFinanceRoutes = secureRouter('/vendor/finance');
const vf = perm('vendor.finance');

vendorFinanceRoutes.get('/wallet', vf, asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const next = await prisma.settlement.findFirst({ where: { vendorId: v.id, status: { in: ['CREATED', 'APPROVED'] } }, orderBy: { createdAt: 'desc' } });
  res.json({ ...walletBalanceView(await getWalletBalances(W.vendor(v.id))), bankVerified: Boolean((await prisma.vendorBankAccount.findUnique({ where: { vendorId: v.id } }))?.verified), vatRegistered: v.vatRegistered, nextPayout: next ? { reference: next.reference, status: next.status, net: Number(next.netAmount) } : null });
}));

vendorFinanceRoutes.get('/statement', vf, validate(dateQ, 'query'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const q = req.query as unknown as DateQ;
  res.json(await walletStatement((await getWalletBalances(W.vendor(v.id))).id, { bucket: q.bucket, ...range(q), page: q.page, pageSize: q.pageSize }));
}));

vendorFinanceRoutes.get('/statement/export', vf, validate(exportQ, 'query'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  await sendStatement(res, (await getWalletBalances(W.vendor(v.id))).id, 'Vendor wallet', req.query as unknown as z.infer<typeof exportQ>);
}));

vendorFinanceRoutes.get('/commissions', vf, validate(dateQ.extend({ kind: z.enum(['SALE', 'REVERSAL']).optional() }), 'query'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const q = req.query as unknown as DateQ & { kind?: 'SALE' | 'REVERSAL' };
  const dr = dateRange(q.from, q.to);
  const where: Prisma.CommissionEntryWhereInput = { vendorId: v.id, ...(q.kind ? { kind: q.kind } : {}), ...(dr ? { createdAt: dr } : {}) };
  const [total, rows, sums] = await Promise.all([
    prisma.commissionEntry.count({ where }),
    prisma.commissionEntry.findMany({ where, include: { orderItem: { select: { name: true } }, vendorOrder: { select: { subOrderNumber: true } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.commissionEntry.groupBy({ by: ['kind'], where, _sum: { commissionAmount: true, commissionVat: true, baseAmount: true } }),
  ]);
  const s = (k: string, f: 'commissionAmount' | 'commissionVat' | 'baseAmount') => Number(sums.find((x) => x.kind === k)?._sum[f] ?? 0);
  res.json({ ...pageOf(rows.map(entryView), total, q.page, q.pageSize), totals: { commission: s('SALE', 'commissionAmount') - s('REVERSAL', 'commissionAmount'), commissionVat: s('SALE', 'commissionVat') - s('REVERSAL', 'commissionVat'), sales: s('SALE', 'baseAmount') - s('REVERSAL', 'baseAmount'), vatRegistered: v.vatRegistered } });
}));

vendorFinanceRoutes.get('/settlements', vf, asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const rows = await prisma.settlement.findMany({ where: { vendorId: v.id }, include: { lines: true, run: { select: { reference: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
  res.json({ items: rows.map(settlementView) });
}));

vendorFinanceRoutes.get('/settlements/:id', vf, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const s = await prisma.settlement.findFirst({ where: { id: String(req.params.id), vendorId: v.id }, include: { lines: true, run: { select: { reference: true } }, vendor: { select: { businessName: true } } } });
  if (!s) throw notFound('Settlement');
  res.json(settlementView(s));
}));

vendorFinanceRoutes.get('/refunds', vf, asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const rows = await prisma.refund.findMany({ where: { vendorOrder: { vendorId: v.id } }, include: { ...refundInclude, returnRequest: { select: { reference: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
  res.json({ items: rows.map((r) => ({ ...refundRow(r), vendorShare: Number(r.vendorReverse), commissionBack: Number(r.commissionReverse), returnReference: r.returnRequest?.reference ?? null })) });
}));

// ═════════════════════════════ Retail Point and delivery partner earnings (own only)
export const earningsRoutes = secureRouter('/earnings');
const ern = perm('earnings.self');

/** The wallets this person may see: the Retail Points they work at, or their own delivery partner wallet. */
async function ownWallets(req: import('express').Request) {
  const out: { ref: ReturnType<typeof W.retailPoint>; label: string; kind: 'RETAIL_POINT' | 'DELIVERY_PARTNER' }[] = [];
  const scope = await scopeFor(req);
  if (!scope.all && scope.retailPointIds.length) {
    const rps = await prisma.retailPoint.findMany({ where: { id: { in: scope.retailPointIds } }, select: { id: true, name: true } });
    for (const rp of rps) out.push({ ref: W.retailPoint(rp.id), label: rp.name, kind: 'RETAIL_POINT' });
  }
  const d = await prisma.deliveryPartner.findUnique({ where: { userId: req.user!.id } });
  if (d) out.push({ ref: W.driver(d.id), label: d.companyName ?? 'Delivery partner', kind: 'DELIVERY_PARTNER' });
  if (!out.length) throw forbidden('This account has no earnings to show.');
  return out;
}

earningsRoutes.get('', ern, asyncHandler(async (req, res) => {
  const own = await ownWallets(req);
  const items = await Promise.all(own.map(async (o) => ({ label: o.label, kind: o.kind, ...walletBalanceView(await getWalletBalances(o.ref)) })));
  res.json({ items });
}));

earningsRoutes.get('/statement/export', ern, validate(exportQ.extend({ walletId: z.string().uuid().optional() }), 'query'), asyncHandler(async (req, res) => {
  const own = await ownWallets(req);
  const q = req.query as unknown as z.infer<typeof exportQ> & { walletId?: string };
  const mine = await Promise.all(own.map(async (o) => ({ o, b: await getWalletBalances(o.ref) })));
  const pick = q.walletId ? mine.find((m) => m.b.id === q.walletId) : mine[0];
  if (!pick) throw notFound('Wallet');
  await sendStatement(res, pick.b.id, pick.o.label, q);
}));

earningsRoutes.get('/statement', ern, validate(dateQ.extend({ walletId: z.string().uuid().optional() }), 'query'), asyncHandler(async (req, res) => {
  const own = await ownWallets(req);
  const q = req.query as unknown as DateQ & { walletId?: string };
  const mine = await Promise.all(own.map(async (o) => ({ o, b: await getWalletBalances(o.ref) })));
  const pick = q.walletId ? mine.find((m) => m.b.id === q.walletId) : mine[0];
  if (!pick) throw notFound('Wallet');
  res.json({ label: pick.o.label, ...(await walletStatement(pick.b.id, { bucket: q.bucket, ...range(q), page: q.page, pageSize: q.pageSize })) });
}));

// ═════════════════════════════ customer dispute (a support ticket linked to an order)
export const disputeRoutes = secureRouter('/account/disputes');
disputeRoutes.post('', perm('account.self'), validate(z.object({ orderNumber: z.string().trim().min(5).max(40), parcel: z.string().trim().max(60).optional(), message: z.string().trim().min(10, 'Tell us a little more (10 characters or more).').max(5000) })), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const order = await prisma.order.findFirst({ where: { orderNumber: String(req.body.orderNumber).toUpperCase(), customerId: c.id }, include: { subOrders: true } });
  if (!order) throw unprocessable('We could not find that order on your account.', { fields: { orderNumber: 'Not one of your orders.' } });
  const sub = req.body.parcel ? order.subOrders.find((s) => s.subOrderNumber === String(req.body.parcel).toUpperCase() || s.id === req.body.parcel) : null;
  if (req.body.parcel && !sub) throw unprocessable('That parcel is not part of this order.', { fields: { parcel: 'Not part of this order.' } });
  const created = await prisma.$transaction(async (tx) => {
    const t = await tx.supportTicket.create({
      data: { reference: newTicketReference(), userId: req.user!.id, orderId: order.id, subject: `Dispute about order ${order.orderNumber}`, category: 'Dispute', messages: { create: { authorId: req.user!.id, authorType: 'customer', body: req.body.message } } },
    });
    const d = await tx.dispute.create({ data: { ticketId: t.id, orderId: order.id, vendorOrderId: sub?.id ?? null } });
    return { t, d };
  });
  void actorFrom;
  res.status(201).json({ id: created.d.id, ticket: created.t.reference, status: created.d.status });
}));
void fromCents;
