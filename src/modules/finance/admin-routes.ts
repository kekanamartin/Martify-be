import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { adminRouter as r } from '../admin/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { audit } from '../../services/audit';
import { getSettings } from '../../services/settings';
import { formatSaDateTime } from '../../lib/datetime';
import { actorFrom, isUuid, YMD, dateRange } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';
import { W, getWalletBalances, walletBalanceView, walletStatement } from './ledger';
import { entryView, listRules, setRule } from './commissions';
import { createPayoutRun, approvePayoutRun, cancelPayoutRun, markSettlementPaid, settlementView } from './settlements';
import { runReconciliation, reconciliationView } from './reconcile';
import { createRefund, processRefund } from './refunds';
import { refundRow } from './routes';
import { manualAdjustment } from './adjustments';

const read = perm('finance.read');
const manage = perm('finance.manage');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });
const pg = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25) });

// ───────────────────────────── dashboard
r.get('/finance/overview', read, asyncHandler(async (_req, res) => {
  const [wallets, runs, last, refundsOpen, disputesOpen, drafts] = await Promise.all([
    prisma.wallet.groupBy({ by: ['type'], _sum: { available: true, pending: true, reserved: true }, _count: true }),
    prisma.settlement.aggregate({ where: { status: { in: ['CREATED', 'APPROVED'] } }, _sum: { netAmount: true }, _count: true }),
    prisma.reconciliationRun.findFirst({ orderBy: { createdAt: 'desc' } }),
    prisma.refund.count({ where: { status: { in: ['PENDING', 'FAILED'] } } }),
    prisma.dispute.count({ where: { status: 'OPEN' } }),
    prisma.payoutRun.findFirst({ where: { status: { in: ['DRAFT', 'APPROVED'] } }, orderBy: { createdAt: 'desc' } }),
  ]);
  const martify = await getWalletBalances(W.martify());
  res.json({
    wallets: wallets.map((w) => ({ type: w.type, count: w._count, available: Number(w._sum.available ?? 0), pending: Number(w._sum.pending ?? 0), reserved: Number(w._sum.reserved ?? 0) })),
    martify: walletBalanceView(martify),
    pendingPayouts: { count: runs._count, amount: Number(runs._sum.netAmount ?? 0), openRun: drafts ? { id: drafts.id, reference: drafts.reference, status: drafts.status } : null },
    refundsToWatch: refundsOpen, openDisputes: disputesOpen,
    reconciliation: last ? reconciliationView(last) : null,
  });
}));

// ───────────────────────────── wallets and ledger
const walletList = pg.extend({ type: z.enum(['CUSTOMER', 'VENDOR', 'RETAIL_POINT', 'DELIVERY_PARTNER', 'MARTIFY']).optional(), q: z.string().trim().max(80).optional() });
r.get('/finance/wallets', read, validate(walletList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof walletList>;
  const where: Prisma.WalletWhereInput = { ...(q.type ? { type: q.type } : {}) };
  const rows = await prisma.wallet.findMany({ where, orderBy: [{ type: 'asc' }, { updatedAt: 'desc' }] });
  const names = new Map<string, string>();
  const ids = (t: string) => rows.filter((w) => w.type === t && w.ownerId).map((w) => w.ownerId!);
  (await prisma.vendor.findMany({ where: { id: { in: ids('VENDOR') } }, select: { id: true, businessName: true } })).forEach((v) => names.set(v.id, v.businessName));
  (await prisma.retailPoint.findMany({ where: { id: { in: ids('RETAIL_POINT') } }, select: { id: true, name: true } })).forEach((v) => names.set(v.id, v.name));
  (await prisma.deliveryPartner.findMany({ where: { id: { in: ids('DELIVERY_PARTNER') } }, include: { user: { select: { firstName: true, lastName: true } } } })).forEach((v) => names.set(v.id, v.companyName ?? `${v.user.firstName} ${v.user.lastName}`));
  (await prisma.customer.findMany({ where: { id: { in: ids('CUSTOMER') } }, include: { user: { select: { firstName: true, lastName: true, email: true } } } })).forEach((v) => names.set(v.id, `${v.user.firstName} ${v.user.lastName} (${v.user.email})`));
  const all = rows.map((w) => ({ id: w.id, type: w.type, owner: w.type === 'MARTIFY' ? 'Martify' : names.get(w.ownerId ?? '') ?? 'Unknown', available: Number(w.available), pending: Number(w.pending), reserved: Number(w.reserved), topUpTotal: Number(w.topUpTotal) }));
  const f = q.q ? all.filter((w) => w.owner.toLowerCase().includes(q.q!.toLowerCase())) : all;
  res.json(pageOf(f.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), f.length, q.page, q.pageSize));
}));

const stmtQ = z.object({ from: z.string().regex(YMD).optional(), to: z.string().regex(YMD).optional(), bucket: z.enum(['AVAILABLE', 'PENDING', 'RESERVED']).default('AVAILABLE'), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) });
r.get('/finance/wallets/:id/statement', read, validate(idParam, 'params'), validate(stmtQ, 'query'), asyncHandler(async (req, res) => {
  const w = await prisma.wallet.findUnique({ where: { id: String(req.params.id) } });
  if (!w) throw notFound('Wallet');
  const q = req.query as unknown as z.infer<typeof stmtQ>;
  const d = dateRange(q.from, q.to);
  res.json({ wallet: { id: w.id, type: w.type, available: Number(w.available), pending: Number(w.pending), reserved: Number(w.reserved) }, ...(await walletStatement(w.id, { bucket: q.bucket, from: d?.gte, to: d?.lte, page: q.page, pageSize: q.pageSize })) });
}));

const ledgerQ = pg.extend({ kind: z.string().trim().max(40).optional(), order: z.string().trim().max(40).optional(), reference: z.string().trim().max(80).optional() });
r.get('/finance/ledger', read, validate(ledgerQ, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof ledgerQ>;
  const where: Prisma.LedgerPostingWhereInput = { ...(q.kind ? { kind: q.kind } : {}), ...(q.reference ? { reference: { contains: q.reference } } : {}), ...(q.order ? { orderId: (await prisma.order.findUnique({ where: { orderNumber: q.order.toUpperCase() }, select: { id: true } }))?.id ?? '00000000-0000-0000-0000-000000000000' } : {}) };
  const [total, rows] = await Promise.all([
    prisma.ledgerPosting.count({ where }),
    prisma.ledgerPosting.findMany({ where, include: { lines: { include: { wallet: { select: { type: true, ownerId: true } } } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map((p) => ({
    id: p.id, reference: p.reference, kind: p.kind, description: p.description, createdBy: p.createdByRole, at: p.createdAt.toISOString(), atText: formatSaDateTime(p.createdAt),
    lines: p.lines.map((l) => ({ id: l.id, account: l.wallet ? `${l.wallet.type}${l.wallet.ownerId ? ':' + l.wallet.ownerId.slice(0, 8) : ''} ${l.bucket}` : l.external, direction: l.direction, amount: Number(l.amount), memo: l.memo })),
  })), total, q.page, q.pageSize));
}));

// ───────────────────────────── reconciliation
r.post('/finance/reconciliation/run', manage, asyncHandler(async (req, res) => {
  const out = await runReconciliation(actorFrom(req, 'ADMIN'));
  await audit(req, 'finance.reconciliation', 'reconciliation', out.id, undefined, { ok: out.ok, difference: out.difference });
  res.status(201).json(out);
}));
r.get('/finance/reconciliation', read, asyncHandler(async (_req, res) => {
  const rows = await prisma.reconciliationRun.findMany({ orderBy: { createdAt: 'desc' }, take: 30 });
  res.json({ items: rows.map(reconciliationView) });
}));

// ───────────────────────────── commissions and fees
r.get('/finance/commission-rules', read, validate(z.object({ history: z.enum(['true', 'false']).optional(), vendorId: z.string().uuid().optional(), categoryId: z.string().uuid().optional() }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as { history?: string; vendorId?: string; categoryId?: string };
  const [categories, vendors] = await Promise.all([
    prisma.category.findMany({ where: { parentId: null }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    prisma.vendor.findMany({ where: { status: 'APPROVED' }, select: { id: true, businessName: true }, orderBy: { businessName: 'asc' } }),
  ]);
  res.json({ items: await listRules({ vendorId: q.vendorId, categoryId: q.categoryId, history: q.history === 'true' }), defaultRate: (await getSettings(['commission.default_rate']))['commission.default_rate'], categories, vendors });
}));

const ruleBody = z.object({
  categoryId: z.string().uuid().nullish(), vendorId: z.string().uuid().nullish(), ratePct: z.number().min(0, 'The rate cannot be below 0.').max(100, 'The rate cannot be above 100.'),
  effectiveFrom: z.string().datetime().optional(), note: z.string().trim().max(300).optional(),
});
r.post('/finance/commission-rules', perm('commission.manage'), validate(ruleBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof ruleBody>;
  const rule = await setRule({ categoryId: b.categoryId ?? null, vendorId: b.vendorId ?? null, ratePct: b.ratePct, effectiveFrom: b.effectiveFrom ? new Date(b.effectiveFrom) : undefined, note: b.note }, actorFrom(req, 'ADMIN'));
  await audit(req, 'commission.rule', 'commission_rule', rule.id, undefined, { categoryId: b.categoryId, vendorId: b.vendorId, ratePct: b.ratePct, effectiveFrom: rule.effectiveFrom });
  res.status(201).json({ id: rule.id });
}));

const adjustBody = z.object({
  walletId: z.string().uuid('Choose a wallet.'), bucket: z.enum(['AVAILABLE', 'PENDING', 'RESERVED']).default('AVAILABLE'), direction: z.enum(['CREDIT', 'DEBIT']),
  amount: z.number().positive('Enter an amount above zero.').max(1_000_000), reason: z.string().trim().min(10, 'Write the reason in at least 10 characters.').max(200),
});
/** A manual correction of one wallet by Finance. Needs a written reason and always leaves an audit entry. */
r.post('/finance/adjustments', manage, validate(adjustBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof adjustBody>;
  const out = await manualAdjustment(actorFrom(req, 'ADMIN'), { walletId: b.walletId, bucket: b.bucket, direction: b.direction, amountCents: toCents(b.amount), reason: b.reason });
  await audit(req, 'wallet.manual_adjustment', 'wallet', b.walletId, undefined, { direction: b.direction, bucket: b.bucket, amount: b.amount, reason: b.reason, reference: out.reference });
  res.status(201).json(out);
}));

const entryQ = pg.extend({ vendorId: z.string().uuid().optional(), order: z.string().trim().max(40).optional() });
r.get('/finance/commissions', read, validate(entryQ, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof entryQ>;
  const where: Prisma.CommissionEntryWhereInput = { ...(q.vendorId ? { vendorId: q.vendorId } : {}), ...(q.order ? { vendorOrder: { order: { orderNumber: q.order.toUpperCase() } } } : {}) };
  const [total, rows] = await Promise.all([
    prisma.commissionEntry.count({ where }),
    prisma.commissionEntry.findMany({ where, include: { orderItem: { select: { name: true } }, vendorOrder: { select: { subOrderNumber: true } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map(entryView), total, q.page, q.pageSize));
}));

const feeKeys = ['retail_point.collection_fee', 'retail_point.return_fee'];
r.get('/finance/retail-point-fees', read, asyncHandler(async (_req, res) => {
  const s = await getSettings(feeKeys);
  const hist = await prisma.auditLog.findMany({ where: { entityType: 'setting', entityId: { in: feeKeys } }, orderBy: { createdAt: 'desc' }, take: 50 });
  res.json({ collection: Number(s['retail_point.collection_fee'] ?? 10), return: Number(s['retail_point.return_fee'] ?? 10), history: hist.map((h) => ({ key: h.entityId, from: (h.before as { value?: unknown } | null)?.value ?? null, to: (h.after as { value?: unknown } | null)?.value ?? null, by: h.actorEmail, at: h.createdAt.toISOString(), atText: formatSaDateTime(h.createdAt) })) });
}));
r.put('/finance/retail-point-fees', perm('commission.manage'), validate(z.object({ collection: z.number().min(0).max(1000).optional(), return: z.number().min(0).max(1000).optional() })), asyncHandler(async (req, res) => {
  const next: Record<string, number | undefined> = { 'retail_point.collection_fee': req.body.collection, 'retail_point.return_fee': req.body.return };
  await prisma.$transaction(async (tx) => {
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) continue;
      const row = await tx.setting.findUnique({ where: { key } });
      if (!row || JSON.stringify(row.value) === JSON.stringify(value)) continue;
      await tx.setting.update({ where: { key }, data: { value, updatedById: req.user!.id } });
      await audit(req, 'setting.update', 'setting', key, { value: row.value }, { value }, tx);
    }
  });
  res.json({ ok: true });
}));

// ───────────────────────────── payouts
r.get('/finance/payout-runs', read, asyncHandler(async (_req, res) => {
  const rows = await prisma.payoutRun.findMany({ include: { settlements: { select: { status: true, netAmount: true } } }, orderBy: { createdAt: 'desc' }, take: 50 });
  res.json({ items: rows.map((p) => ({ id: p.id, reference: p.reference, status: p.status, cutoffAt: p.cutoffAt.toISOString(), createdAt: p.createdAt.toISOString(), createdAtText: formatSaDateTime(p.createdAt), settlements: p.settlements.length, payable: p.settlements.filter((s) => ['CREATED', 'APPROVED', 'PAID'].includes(s.status)).reduce((n, s) => n + Number(s.netAmount), 0), paidAt: p.paidAt?.toISOString() ?? null })) });
}));
r.post('/finance/payout-runs', manage, asyncHandler(async (req, res) => {
  const out = await createPayoutRun(actorFrom(req, 'ADMIN'));
  await audit(req, 'payout.run_create', 'payout_run', out.run.id, undefined, { reference: out.run.reference, settlements: out.settlements });
  res.status(201).json({ id: out.run.id, reference: out.run.reference, settlements: out.settlements });
}));
r.get('/finance/payout-runs/:id', read, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const run = await prisma.payoutRun.findUnique({ where: { id: String(req.params.id) }, include: { settlements: { include: { lines: true, vendor: { select: { businessName: true } }, run: { select: { reference: true } } }, orderBy: { createdAt: 'asc' } } } });
  if (!run) throw notFound('Payout run');
  res.json({ id: run.id, reference: run.reference, status: run.status, cutoffAt: run.cutoffAt.toISOString(), approvedAt: run.approvedAt?.toISOString() ?? null, paidAt: run.paidAt?.toISOString() ?? null, settlements: run.settlements.map(settlementView) });
}));
r.post('/finance/payout-runs/:id/approve', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const run = await approvePayoutRun(String(req.params.id), actorFrom(req, 'ADMIN'));
  await audit(req, 'payout.run_approve', 'payout_run', run.id, undefined, { reference: run.reference });
  res.json({ id: run.id, status: run.status });
}));
r.post('/finance/payout-runs/:id/cancel', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const run = await cancelPayoutRun(String(req.params.id));
  await audit(req, 'payout.run_cancel', 'payout_run', run.id, undefined, { reference: run.reference });
  res.json({ id: run.id, status: run.status });
}));
r.post('/finance/settlements/:id/paid', manage, validate(idParam, 'params'), validate(z.object({ reference: z.string().trim().min(3, 'Enter the bank payment reference.').max(100) })), asyncHandler(async (req, res) => {
  const s = await markSettlementPaid(String(req.params.id), req.body.reference, actorFrom(req, 'ADMIN'));
  await audit(req, 'payout.paid', 'settlement', s.id, undefined, { reference: s.reference, bankReference: req.body.reference, net: Number(s.netAmount) });
  res.json({ id: s.id, status: s.status, paidReference: s.paidReference });
}));
r.get('/finance/settlements', read, validate(pg.extend({ vendorId: z.string().uuid().optional() }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof pg> & { vendorId?: string };
  const where = q.vendorId ? { vendorId: q.vendorId } : {};
  const [total, rows] = await Promise.all([prisma.settlement.count({ where }), prisma.settlement.findMany({ where, include: { lines: true, vendor: { select: { businessName: true } }, run: { select: { reference: true } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(settlementView), total, q.page, q.pageSize));
}));

// ───────────────────────────── refunds and disputes
const refundList = pg.extend({ status: z.enum(['PENDING', 'COMPLETED', 'FAILED']).optional(), order: z.string().trim().max(40).optional() });
r.get('/finance/refunds', read, validate(refundList, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof refundList>;
  const where: Prisma.RefundWhereInput = { ...(q.status ? { status: q.status } : {}), ...(q.order ? { order: { orderNumber: q.order.toUpperCase() } } : {}) };
  const [total, rows] = await Promise.all([
    prisma.refund.count({ where }),
    prisma.refund.findMany({ where, include: { order: { select: { orderNumber: true } }, vendorOrder: { select: { subOrderNumber: true, vendor: { select: { businessName: true } } } }, returnRequest: { select: { reference: true } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map((x) => ({ ...refundRow(x), vendor: x.vendorOrder?.vendor.businessName ?? null, vendorShare: Number(x.vendorReverse), martifyShare: Number(x.martifyReverse), commissionBack: Number(x.commissionReverse), returnReference: x.returnRequest?.reference ?? null, destination: x.destination })), total, q.page, q.pageSize));
}));

const manualRefund = z.object({
  orderNumber: z.string().trim().min(5).max(40), parcel: z.string().trim().max(60).optional(), reason: z.string().trim().min(3, 'Give a reason.').max(500),
  amount: z.number().positive().optional(), items: z.array(z.object({ orderItemId: z.string().uuid(), quantity: z.number().int().min(1) })).optional(), includeDelivery: z.boolean().optional(), destination: z.enum(['ORIGINAL', 'WALLET']).optional(),
}).refine((b) => (b.amount !== undefined) !== (b.items !== undefined && b.items.length > 0), { message: 'Give either an amount or the items to refund.' });

/** A refund decided by Finance (no goods coming back), through the same engine as returns. */
r.post('/finance/refunds', manage, validate(manualRefund), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof manualRefund>;
  const order = await prisma.order.findUnique({ where: { orderNumber: b.orderNumber.toUpperCase() }, include: { subOrders: true } });
  if (!order) throw notFound('Order');
  const sub = b.parcel ? order.subOrders.find((s) => s.subOrderNumber === b.parcel!.toUpperCase() || s.id === b.parcel) : null;
  if (b.parcel && !sub) throw unprocessable('That parcel is not part of this order.');
  const refund = await prisma.$transaction(async (tx) => {
    const rf = await createRefund(tx, { orderId: order.id, vendorOrderId: sub?.id, amountCents: b.amount !== undefined ? toCents(b.amount) : undefined, items: b.items, includeDelivery: b.includeDelivery, reason: b.reason, actor: actorFrom(req, 'ADMIN'), destination: b.destination });
    await audit(req, 'refund.create', 'refund', rf.id, undefined, { reference: rf.reference, amount: Number(rf.amount), reason: b.reason }, tx);
    return rf;
  });
  res.status(201).json(refundRow({ ...(await processRefund(refund.id)), order: { orderNumber: order.orderNumber }, vendorOrder: sub ? { subOrderNumber: sub.subOrderNumber } : null }));
}));

r.post('/finance/refunds/:id/retry', manage, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const rf = await prisma.refund.findUnique({ where: { id: String(req.params.id) } });
  if (!rf) throw notFound('Refund');
  if (rf.status === 'COMPLETED') throw conflict('This refund was already paid.');
  await audit(req, 'refund.retry', 'refund', rf.id, { status: rf.status }, { status: 'PENDING' });
  const done = await processRefund(rf.id);
  res.json({ id: done.id, status: done.status, failureReason: done.failureReason });
}));

r.get('/finance/disputes', read, asyncHandler(async (_req, res) => {
  const rows = await prisma.dispute.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
  const tickets = await prisma.supportTicket.findMany({ where: { id: { in: rows.map((d) => d.ticketId) } }, include: { messages: { orderBy: { createdAt: 'asc' }, take: 1 }, order: { select: { orderNumber: true, total: true } } } });
  res.json({ items: rows.map((d) => { const t = tickets.find((x) => x.id === d.ticketId); return { id: d.id, ticket: t?.reference ?? null, orderNumber: t?.order?.orderNumber ?? null, orderTotal: Number(t?.order?.total ?? 0), message: t?.messages[0]?.body ?? '', status: d.status, decisionNote: d.decisionNote, refundId: d.refundId, createdAt: d.createdAt.toISOString(), createdAtText: formatSaDateTime(d.createdAt), decidedAt: d.decidedAt?.toISOString() ?? null }; }) });
}));

const decideBody = z.object({
  decision: z.enum(['REFUND', 'PARTIAL_REFUND', 'REJECT']), note: z.string().trim().min(3, 'Give the customer a reason.').max(1000),
  amount: z.number().positive().optional(), items: z.array(z.object({ orderItemId: z.string().uuid(), quantity: z.number().int().min(1) })).optional(), includeDelivery: z.boolean().optional(),
});
r.post('/finance/disputes/:id/decide', manage, validate(idParam, 'params'), validate(decideBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof decideBody>;
  const d = await prisma.dispute.findUnique({ where: { id: String(req.params.id) } });
  if (!d) throw notFound('Dispute');
  if (d.status !== 'OPEN') throw conflict('This dispute was already decided.');
  const order = await prisma.order.findUniqueOrThrow({ where: { id: d.orderId }, include: { subOrders: true } });
  const actor = actorFrom(req, 'ADMIN');
  let refundId: string | null = null;
  const out = await prisma.$transaction(async (tx) => {
    let status: 'REFUNDED' | 'PARTIALLY_REFUNDED' | 'REJECTED' = 'REJECTED';
    if (b.decision !== 'REJECT') {
      const remaining = order.subOrders.filter((s) => s.id === d.vendorOrderId || !d.vendorOrderId).reduce((n, s) => n + toCents(s.total), 0);
      const full = b.decision === 'REFUND' && !b.items?.length && b.amount === undefined;
      if (b.decision === 'PARTIAL_REFUND' && b.amount === undefined && !b.items?.length) throw unprocessable('Give an amount or the items for a partial refund.');
      const rf = await createRefund(tx, {
        orderId: order.id, vendorOrderId: d.vendorOrderId, amountCents: b.items?.length ? undefined : b.amount !== undefined ? toCents(b.amount) : full ? await fullRefundCents(tx, order.id, d.vendorOrderId, remaining) : undefined,
        items: b.items, includeDelivery: b.includeDelivery, reason: `Dispute: ${b.note}`.slice(0, 500), actor, disputeId: d.id,
      });
      refundId = rf.id;
      status = b.decision === 'REFUND' ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    }
    await tx.dispute.update({ where: { id: d.id }, data: { status, decisionNote: b.note, refundId, decidedById: actor.id, decidedAt: new Date() } });
    await tx.supportMessage.create({ data: { ticketId: d.ticketId, authorId: actor.id, authorType: 'staff', body: `Decision: ${b.decision === 'REJECT' ? 'no refund' : b.decision === 'REFUND' ? 'refund' : 'partial refund'}. ${b.note}` } });
    await tx.supportTicket.update({ where: { id: d.ticketId }, data: { status: 'CLOSED', closedAt: new Date(), closedById: actor.id } });
    await audit(req, 'dispute.decide', 'dispute', d.id, { status: d.status }, { status, decision: b.decision, refundId, note: b.note }, tx);
    return status;
  });
  if (refundId) await processRefund(refundId);
  res.json({ id: d.id, status: out, refundId });
}));

async function fullRefundCents(tx: Prisma.TransactionClient, orderId: string, vendorOrderId: string | null, fallback: number) {
  const done = await tx.refund.aggregate({ where: { orderId, ...(vendorOrderId ? { vendorOrderId } : {}), destination: { not: 'UNALLOCATED' }, status: { in: ['PENDING', 'COMPLETED'] } }, _sum: { amount: true } });
  return fallback - toCents(done._sum.amount ?? 0);
}
void isUuid;
void fromCents;
