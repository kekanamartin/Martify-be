import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { formatSaDateTime } from '../../lib/datetime';
import type { SheetColumn } from '../../lib/spreadsheet';
import { dateRange } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';
import { PAID_STATUSES } from '../commerce/status';

/**
 * Reports. Every report is built from the commission records, the refunds, the stock tables or the ledger, and every report
 * carries "checks": the same total worked out a second way from the source data. A check that fails is shown to the reader.
 * Money is held in whole cents inside a report and shown in rand at the edge.
 */
export interface ReportContext { from?: string; to?: string; vendorId?: string }
export interface Check { label: string; reportCents: number; sourceCents: number; ok: boolean }
export interface ReportResult {
  key: string; title: string; description: string; basis: string; from: string | null; to: string | null;
  columns: SheetColumn[]; rows: Record<string, unknown>[]; totals: Record<string, unknown>; checks: Check[]; generatedAt: string;
}
export interface ReportDef { key: string; title: string; description: string; group: 'Sales' | 'Stock' | 'Money' | 'Returns'; /** vendors may run it (own data only) */ vendor: boolean; /** staff permission */ access: 'reports.read' | 'finance.read'; run: (c: ReportContext) => Promise<Omit<ReportResult, 'key' | 'title' | 'description' | 'from' | 'to' | 'generatedAt'>> }

const check = (label: string, reportCents: number, sourceCents: number): Check => ({ label, reportCents, sourceCents, ok: reportCents === sourceCents });
const sumBy = <T>(xs: T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);
const col = (key: string, label: string, type: SheetColumn['type'] = 'money'): SheetColumn => ({ key, label, type });

// ---------- sales facts (delivered sales and refunded goods) ----------
interface Fact {
  vendorId: string; vendorName: string; parcelId: string; warehouseId: string | null; retailPointId: string | null; province: string; categoryId: string | null;
  units: number; gross: number; refunds: number; commission: number; commissionBack: number;
}

async function topCategories() {
  const cats = await prisma.category.findMany({ select: { id: true, parentId: true, name: true } });
  const byId = new Map(cats.map((c) => [c.id, c]));
  const top = (id: string) => { let c = byId.get(id); const seen = new Set<string>(); while (c?.parentId && !seen.has(c.id)) { seen.add(c.id); c = byId.get(c.parentId); } return c ?? null; };
  return { top };
}

export async function salesFacts(ctx: ReportContext): Promise<Fact[]> {
  const range = dateRange(ctx.from, ctx.to);
  const vendorWhere = ctx.vendorId ? { vendorId: ctx.vendorId } : {};
  const [entries, refunds, retailPoints, cats] = await Promise.all([
    prisma.commissionEntry.findMany({
      where: { ...vendorWhere, ...(range ? { createdAt: range } : {}) },
      include: { orderItem: { select: { categoryId: true } }, vendorOrder: { select: { id: true, vendorId: true, warehouseId: true, vendor: { select: { businessName: true } }, order: { select: { retailPointId: true, shippingAddress: true } } } } },
    }),
    prisma.refund.findMany({
      where: { status: 'COMPLETED', vendorOrderId: ctx.vendorId ? { not: null } : { not: null }, ...(ctx.vendorId ? { vendorOrder: { vendorId: ctx.vendorId } } : {}), ...(range ? { completedAt: range } : {}) },
      include: { items: { include: { orderItem: { select: { categoryId: true } } } }, vendorOrder: { select: { id: true, vendorId: true, warehouseId: true, vendor: { select: { businessName: true } }, order: { select: { retailPointId: true, shippingAddress: true } } } } },
    }),
    prisma.retailPoint.findMany({ select: { id: true, province: { select: { name: true } } } }),
    topCategories(),
  ]);
  const rpProvince = new Map(retailPoints.map((r) => [r.id, r.province.name]));
  type Sub = NonNullable<(typeof refunds)[number]['vendorOrder']>;
  const dims = (v: Sub) => {
    const addr = (v.order.shippingAddress ?? null) as { province?: string } | null;
    const province = addr?.province ?? (v.order.retailPointId ? rpProvince.get(v.order.retailPointId) : null) ?? 'Not recorded';
    return { vendorId: v.vendorId, vendorName: v.vendor.businessName, parcelId: v.id, warehouseId: v.warehouseId, retailPointId: v.order.retailPointId, province };
  };
  const out: Fact[] = [];
  for (const e of entries) {
    const d = dims(e.vendorOrder as Sub);
    const cat = cats.top(e.orderItem.categoryId)?.id ?? null;
    if (e.kind === 'SALE') out.push({ ...d, categoryId: cat, units: e.quantity, gross: toCents(e.baseAmount), refunds: 0, commission: toCents(e.commissionAmount), commissionBack: 0 });
    else out.push({ ...d, categoryId: cat, units: 0, gross: 0, refunds: 0, commission: 0, commissionBack: toCents(e.commissionAmount) });
  }
  for (const r of refunds) {
    if (!r.vendorOrder) continue;
    const d = dims(r.vendorOrder);
    let split = 0;
    for (const i of r.items) { const g = toCents(i.goodsAmount); split += g; out.push({ ...d, categoryId: cats.top(i.orderItem.categoryId)?.id ?? null, units: 0, gross: 0, refunds: g, commission: 0, commissionBack: 0 }); }
    const rest = toCents(r.goodsAmount) - split;
    if (rest !== 0) out.push({ ...d, categoryId: null, units: 0, gross: 0, refunds: rest, commission: 0, commissionBack: 0 });
  }
  return out;
}

async function sourceSales(ctx: ReportContext) {
  const range = dateRange(ctx.from, ctx.to);
  const [sale, rev, ref] = await Promise.all([
    prisma.commissionEntry.aggregate({ where: { kind: 'SALE', ...(ctx.vendorId ? { vendorId: ctx.vendorId } : {}), ...(range ? { createdAt: range } : {}) }, _sum: { baseAmount: true, commissionAmount: true } }),
    prisma.commissionEntry.aggregate({ where: { kind: 'REVERSAL', ...(ctx.vendorId ? { vendorId: ctx.vendorId } : {}), ...(range ? { createdAt: range } : {}) }, _sum: { commissionAmount: true } }),
    prisma.refund.aggregate({ where: { status: 'COMPLETED', vendorOrderId: { not: null }, ...(ctx.vendorId ? { vendorOrder: { vendorId: ctx.vendorId } } : {}), ...(range ? { completedAt: range } : {}) }, _sum: { goodsAmount: true } }),
  ]);
  return { gross: toCents(sale._sum.baseAmount), commission: toCents(sale._sum.commissionAmount), back: toCents(rev._sum.commissionAmount), refunds: toCents(ref._sum.goodsAmount) };
}

type Dim = 'vendor' | 'province' | 'category' | 'warehouse' | 'retail-point';
const DIM_LABEL: Record<Dim, string> = { vendor: 'Vendor', province: 'Province', category: 'Category', warehouse: 'Warehouse', 'retail-point': 'Retail Point' };

async function salesByDim(dim: Dim, ctx: ReportContext) {
  const [facts, warehouses, rps, cats, src] = await Promise.all([
    salesFacts(ctx), prisma.warehouse.findMany({ select: { id: true, name: true } }), prisma.retailPoint.findMany({ select: { id: true, name: true } }), prisma.category.findMany({ select: { id: true, name: true } }), sourceSales(ctx),
  ]);
  const wName = new Map(warehouses.map((w) => [w.id, w.name]));
  const rName = new Map(rps.map((r) => [r.id, r.name]));
  const cName = new Map(cats.map((c) => [c.id, c.name]));
  const keyOf = (f: Fact): [string, string] => {
    switch (dim) {
      case 'vendor': return [f.vendorId, f.vendorName];
      case 'province': return [f.province, f.province];
      case 'category': return f.categoryId ? [f.categoryId, cName.get(f.categoryId) ?? 'Unknown'] : ['none', 'Refunds not split by item'];
      case 'warehouse': return f.warehouseId ? [f.warehouseId, wName.get(f.warehouseId) ?? 'Unknown'] : ['none', 'Vendor ships the goods'];
      default: return f.retailPointId ? [f.retailPointId, rName.get(f.retailPointId) ?? 'Unknown'] : ['none', 'Home delivery'];
    }
  };
  const groups = new Map<string, { label: string; parcels: Set<string>; units: number; gross: number; refunds: number; commission: number }>();
  for (const f of facts) {
    const [k, label] = keyOf(f);
    const g = groups.get(k) ?? { label, parcels: new Set<string>(), units: 0, gross: 0, refunds: 0, commission: 0 };
    if (f.gross > 0) g.parcels.add(f.parcelId);
    g.units += f.units; g.gross += f.gross; g.refunds += f.refunds; g.commission += f.commission - f.commissionBack;
    groups.set(k, g);
  }
  const rows = [...groups.values()].map((g) => ({ label: g.label, parcels: g.parcels.size, units: g.units, gross: g.gross, refunds: g.refunds, net: g.gross - g.refunds, commission: g.commission })).sort((a, b) => b.net - a.net || a.label.localeCompare(b.label));
  const allParcels = new Set(facts.filter((f) => f.gross > 0).map((f) => f.parcelId));
  const totals = { parcels: allParcels.size, units: sumBy(rows, (r) => r.units), gross: sumBy(rows, (r) => r.gross), refunds: sumBy(rows, (r) => r.refunds), net: sumBy(rows, (r) => r.net), commission: sumBy(rows, (r) => r.commission) };
  return {
    basis: 'Sales are counted when the parcel is delivered. Refunds are counted when they are paid. Amounts include VAT where the vendor charges it.',
    columns: [col('label', DIM_LABEL[dim], 'text'), col('parcels', 'Parcels', 'int'), col('units', 'Units', 'int'), col('gross', 'Sales'), col('refunds', 'Refunds'), col('net', 'Net sales'), col('commission', 'Commission (after reversals)')],
    rows, totals,
    checks: [check('Sales equal the commission records', totals.gross, src.gross), check('Refunds equal the paid refunds', totals.refunds, src.refunds), check('Commission equals the commission records', totals.commission, src.commission - src.back)],
  };
}

// ---------- stock value ----------
async function stockValue(ctx: ReportContext) {
  const rows = await prisma.$queryRaw<{ id: string; name: string; skus: bigint; units: bigint; reserved: bigint; damaged: bigint; value: string }[]>`
    SELECT w."id"::text AS id, w."name", COUNT(*)::bigint AS skus, COALESCE(SUM(i."quantity_on_hand"), 0)::bigint AS units, COALESCE(SUM(i."quantity_reserved"), 0)::bigint AS reserved, COALESCE(SUM(i."quantity_damaged"), 0)::bigint AS damaged,
      COALESCE(SUM(i."quantity_on_hand" * COALESCE(v."price", p."effective_price")), 0)::text AS value
    FROM "inventory" i JOIN "warehouses" w ON w."id" = i."warehouse_id" JOIN "products" p ON p."id" = i."product_id" LEFT JOIN "product_variants" v ON v."id" = i."variant_id"
    WHERE (${ctx.vendorId ?? null}::uuid IS NULL OR p."vendor_id" = ${ctx.vendorId ?? null}::uuid)
    GROUP BY w."id", w."name" ORDER BY w."name"`;
  const out = rows.map((r) => ({ label: r.name, skus: Number(r.skus), units: Number(r.units), reserved: Number(r.reserved), damaged: Number(r.damaged), value: toCents(r.value) }));
  const totals = { skus: sumBy(out, (r) => r.skus), units: sumBy(out, (r) => r.units), reserved: sumBy(out, (r) => r.reserved), damaged: sumBy(out, (r) => r.damaged), value: sumBy(out, (r) => r.value) };
  const items = await prisma.inventory.findMany({ where: ctx.vendorId ? { product: { vendorId: ctx.vendorId } } : {}, include: { product: { select: { effectivePrice: true } }, variant: { select: { price: true } } } });
  const second = sumBy(items, (i) => i.quantityOnHand * toCents(i.variant?.price ?? i.product.effectivePrice));
  return {
    basis: 'Stock held in Martify warehouses right now, valued at the selling price (VAT included where charged). Martify does not record what vendors paid for the goods. The date filter does not apply.',
    columns: [col('label', 'Warehouse', 'text'), col('skus', 'Stock lines', 'int'), col('units', 'Units on hand', 'int'), col('reserved', 'Reserved', 'int'), col('damaged', 'Damaged', 'int'), col('value', 'Value at selling price')],
    rows: out, totals, checks: [check('Value equals the stock lines added up one by one', totals.value, second)],
  };
}

// ---------- commissions ----------
async function commissionsReport(ctx: ReportContext) {
  const range = dateRange(ctx.from, ctx.to);
  const entries = await prisma.commissionEntry.findMany({ where: { ...(ctx.vendorId ? { vendorId: ctx.vendorId } : {}), ...(range ? { createdAt: range } : {}) }, include: { vendorOrder: { select: { vendor: { select: { businessName: true } } } } } });
  const groups = new Map<string, { label: string; base: number; charged: number; back: number; vat: number }>();
  for (const e of entries) {
    const g = groups.get(e.vendorId) ?? { label: e.vendorOrder.vendor.businessName, base: 0, charged: 0, back: 0, vat: 0 };
    if (e.kind === 'SALE') { g.base += toCents(e.baseAmount); g.charged += toCents(e.commissionAmount); g.vat += toCents(e.commissionVat); } else { g.back += toCents(e.commissionAmount); g.vat -= toCents(e.commissionVat); }
    groups.set(e.vendorId, g);
  }
  const rows = [...groups.values()].map((g) => ({ label: g.label, base: g.base, charged: g.charged, back: g.back, net: g.charged - g.back, vat: g.vat })).sort((a, b) => b.net - a.net);
  const totals = { base: sumBy(rows, (r) => r.base), charged: sumBy(rows, (r) => r.charged), back: sumBy(rows, (r) => r.back), net: sumBy(rows, (r) => r.net), vat: sumBy(rows, (r) => r.vat) };
  const src = await sourceSales(ctx);
  return {
    basis: 'Commission is charged when a parcel is delivered and taken back in proportion when goods are refunded. The VAT column is the VAT inside the commission (only when Martify is VAT registered).',
    columns: [col('label', 'Vendor', 'text'), col('base', 'Sales the rate was applied to'), col('charged', 'Commission charged'), col('back', 'Commission taken back'), col('net', 'Net commission'), col('vat', 'VAT inside the commission')],
    rows, totals, checks: [check('Sales equal the commission records', totals.base, src.gross), check('Net commission equals the commission records', totals.net, src.commission - src.back)],
  };
}

// ---------- ledger helpers ----------
async function martifyByKind(range: { gte?: Date; lte?: Date } | undefined) {
  const gte = range?.gte ?? null; const lte = range?.lte ?? null;
  const rows = await prisma.$queryRaw<{ kind: string; net: string; n: bigint }[]>`
    SELECT p."kind", SUM(CASE WHEN l."direction" = 'CREDIT' THEN l."amount" ELSE -l."amount" END)::text AS net, COUNT(DISTINCT p."id")::bigint AS n
    FROM "ledger_lines" l JOIN "ledger_postings" p ON p."id" = l."posting_id" JOIN "wallets" w ON w."id" = l."wallet_id"
    WHERE w."type" = 'MARTIFY' AND (${gte}::timestamptz IS NULL OR p."created_at" >= ${gte}::timestamptz) AND (${lte}::timestamptz IS NULL OR p."created_at" <= ${lte}::timestamptz)
    GROUP BY p."kind"`;
  return rows.map((r) => ({ kind: r.kind, cents: toCents(r.net), n: Number(r.n) }));
}
async function martifyTotal(range: { gte?: Date; lte?: Date } | undefined) {
  const gte = range?.gte ?? null; const lte = range?.lte ?? null;
  const r = await prisma.$queryRaw<{ net: string | null }[]>`
    SELECT SUM(CASE WHEN l."direction" = 'CREDIT' THEN l."amount" ELSE -l."amount" END)::text AS net FROM "ledger_lines" l JOIN "wallets" w ON w."id" = l."wallet_id"
    WHERE w."type" = 'MARTIFY' AND (${gte}::timestamptz IS NULL OR l."created_at" >= ${gte}::timestamptz) AND (${lte}::timestamptz IS NULL OR l."created_at" <= ${lte}::timestamptz)`;
  return toCents(r[0]?.net ?? 0);
}

async function profit(ctx: ReportContext) {
  const range = dateRange(ctx.from, ctx.to);
  const kinds = await martifyByKind(range);
  const pick = (...ks: string[]) => kinds.filter((k) => ks.includes(k.kind));
  const used = new Set<string>();
  const row = (label: string, group: 'Earned' | 'Cost' | 'Held', ...ks: string[]) => { ks.forEach((k) => used.add(k)); const m = pick(...ks); return { label, group, count: sumBy(m, (x) => x.n), amount: sumBy(m, (x) => x.cents) }; };
  const earned = row('Commission and fees on paid orders', 'Earned', 'ORDER_PAID');
  const refunds = row('Martify share of refunds', 'Cost', 'REFUND', 'REFUND_PAID');
  const payfast = row('PayFast fees', 'Cost', 'PROVIDER_FEE');
  const rp = row('Retail Point fees (after refunds)', 'Cost', 'RETAIL_POINT_FEE', 'RETAIL_POINT_FEE_BACK');
  const courier = row('Courier costs', 'Cost', 'COURIER_COST');
  const held = row('Customer money held, not income', 'Held', 'UNALLOCATED_PAYMENT');
  const otherKinds = kinds.filter((k) => !used.has(k.kind));
  const other = { label: 'Other adjustments', group: 'Cost' as const, count: sumBy(otherKinds, (x) => x.n), amount: sumBy(otherKinds, (x) => x.cents) };
  const rows = [earned, refunds, payfast, rp, courier, other, held].filter((r) => r.count > 0 || r.group !== 'Held').map((r) => ({ label: r.label, group: r.group === 'Earned' ? 'Income' : r.group === 'Cost' ? 'Cost or reduction' : 'Not income', count: r.count, amount: r.amount }));
  const profitCents = sumBy(rows.filter((r) => r.group !== 'Not income'), (r) => r.amount);
  const all = sumBy(rows, (r) => r.amount);
  const ledgerTotal = await martifyTotal(range);
  return {
    basis: 'Counted from the ledger when money moves (cash basis): what Martify keeps from paid orders, minus its share of refunds, PayFast fees, Retail Point fees and courier costs. Negative numbers are costs.',
    columns: [col('label', 'Item', 'text'), col('group', 'Kind', 'text'), col('count', 'Postings', 'int'), col('amount', 'Amount')],
    rows, totals: { amount: profitCents, count: sumBy(rows, (r) => r.count) },
    checks: [check('All rows equal the Martify wallet in the ledger', all, ledgerTotal)],
  };
}

async function deliveryCosts(ctx: ReportContext) {
  const range = dateRange(ctx.from, ctx.to);
  const kinds = await martifyByKind(range);
  const get = (k: string) => kinds.find((x) => x.kind === k) ?? { cents: 0, n: 0 };
  const courier = get('COURIER_COST'); const fee = get('RETAIL_POINT_FEE'); const back = get('RETAIL_POINT_FEE_BACK');
  const rows = [
    { label: 'Courier cost for home deliveries', count: courier.n, amount: -courier.cents },
    { label: 'Retail Point fees (collections and returns)', count: fee.n, amount: -fee.cents },
    { label: 'Retail Point fees taken back on refunds', count: back.n, amount: -back.cents },
  ];
  const totals = { count: sumBy(rows, (r) => r.count), amount: sumBy(rows, (r) => r.amount) };
  // Source side: the fee records of the fee postings in the period (a posting is matched to its record by the fee id in its reference).
  const gte = range?.gte ?? null; const lte = range?.lte ?? null;
  const feePostings = await prisma.$queryRaw<{ id: string; ledger: string }[]>`
    SELECT p."source_id" AS id, SUM(CASE WHEN l."direction" = 'CREDIT' THEN l."amount" ELSE -l."amount" END)::text AS ledger
    FROM "ledger_postings" p JOIN "ledger_lines" l ON l."posting_id" = p."id" JOIN "wallets" w ON w."id" = l."wallet_id"
    WHERE p."kind" = 'RETAIL_POINT_FEE' AND w."type" = 'MARTIFY' AND p."source_id" ~ '^[0-9a-f-]{36}$' AND (${gte}::timestamptz IS NULL OR p."created_at" >= ${gte}::timestamptz) AND (${lte}::timestamptz IS NULL OR p."created_at" <= ${lte}::timestamptz)
    GROUP BY p."source_id"`;
  const feeRecords = await prisma.retailPointFee.findMany({ where: { id: { in: feePostings.map((f) => f.id) } }, select: { id: true, amount: true } });
  const known = new Set(feeRecords.map((f) => f.id));
  const feeLedger = sumBy(feePostings.filter((f) => known.has(f.id)), (f) => -toCents(f.ledger));
  const feeRecordTotal = sumBy(feeRecords, (f) => toCents(f.amount));
  const delivered = await prisma.vendorOrder.aggregate({ where: { status: { in: PAID_STATUSES }, ...(range ? { createdAt: range } : {}) }, _sum: { deliveryFee: true } });
  return {
    basis: 'What Martify pays to get parcels to customers, from the ledger. Costs are shown as positive amounts. Delivery fees charged to customers are in the profit report.',
    columns: [col('label', 'Cost', 'text'), col('count', 'Postings', 'int'), col('amount', 'Amount')],
    rows, totals: { ...totals, memo: toCents(delivered._sum.deliveryFee) },
    checks: [check('Retail Point fees in the ledger equal the fee records', feeLedger, feeRecordTotal)],
  };
}

async function returnsRefunds(ctx: ReportContext) {
  const range = dateRange(ctx.from, ctx.to);
  const refunds = await prisma.refund.findMany({
    where: { ...(ctx.vendorId ? { vendorOrder: { vendorId: ctx.vendorId } } : {}), ...(range ? { createdAt: range } : {}) },
    include: { order: { select: { orderNumber: true } }, vendorOrder: { select: { subOrderNumber: true, vendor: { select: { businessName: true } } } }, returnRequest: { select: { reference: true } } }, orderBy: { createdAt: 'desc' },
  });
  const STATUS: Record<string, string> = { COMPLETED: 'Refunded', PENDING: 'Pending', FAILED: 'Failed' };
  const rows = refunds.map((r) => ({
    date: formatSaDateTime(r.completedAt ?? r.createdAt).slice(0, 11), reference: r.reference, order: r.order.orderNumber, parcel: r.vendorOrder?.subOrderNumber ?? '', vendor: r.vendorOrder?.vendor.businessName ?? '', return: r.returnRequest?.reference ?? '',
    reason: r.reason, goods: toCents(r.goodsAmount), delivery: toCents(r.deliveryAmount), amount: toCents(r.amount), wallet: toCents(r.walletAmount), original: toCents(r.amount) - toCents(r.walletAmount), status: STATUS[r.status] ?? r.status, _done: r.status === 'COMPLETED' ? 1 : 0,
  }));
  const done = rows.filter((r) => r._done);
  const totals = { goods: sumBy(done, (r) => r.goods), delivery: sumBy(done, (r) => r.delivery), amount: sumBy(done, (r) => r.amount), wallet: sumBy(done, (r) => r.wallet), original: sumBy(done, (r) => r.original) };
  let ledgerCents = 0;
  const ids = refunds.filter((r) => r.status === 'COMPLETED').map((r) => r.id);
  if (ids.length) {
    const refs = ids.map((id) => `REFUND_DONE:${id}`);
    const l = await prisma.$queryRaw<{ total: string | null }[]>`
      SELECT SUM(l."amount")::text AS total FROM "ledger_lines" l JOIN "ledger_postings" p ON p."id" = l."posting_id" LEFT JOIN "wallets" w ON w."id" = l."wallet_id"
      WHERE p."reference" IN (${Prisma.join(refs)}) AND l."direction" = 'CREDIT' AND (l."external" = 'PAYFAST' OR w."type" = 'CUSTOMER')`;
    ledgerCents = toCents(l[0]?.total ?? 0);
  }
  return {
    basis: 'Every refund created in the period. Totals count only refunds that were paid. Delivery is the part of the refund that gave back delivery fees.',
    columns: [col('date', 'Date', 'text'), col('reference', 'Refund', 'text'), col('order', 'Order', 'text'), col('parcel', 'Parcel', 'text'), col('vendor', 'Vendor', 'text'), col('return', 'Return', 'text'), col('reason', 'Reason', 'text'), col('goods', 'Goods'), col('delivery', 'Delivery'), col('amount', 'Total refunded'), col('wallet', 'To wallet'), col('original', 'To card or bank'), col('status', 'Status', 'text')],
    rows: rows.map(({ _done, ...r }) => r), totals,
    checks: ctx.vendorId ? [] : [check('Paid refunds equal the ledger postings', totals.amount, ledgerCents)],
  };
}

async function paymentReconciliation(ctx: ReportContext) {
  const range = dateRange(ctx.from, ctx.to);
  const gte = range?.gte ?? null; const lte = range?.lte ?? null;
  const lines = await prisma.$queryRaw<{ kind: string; direction: string; total: string; ids: string[] }[]>`
    SELECT p."kind", l."direction"::text AS direction, SUM(l."amount")::text AS total, ARRAY_AGG(DISTINCT p."source_id") FILTER (WHERE p."source_id" IS NOT NULL) AS ids
    FROM "ledger_lines" l JOIN "ledger_postings" p ON p."id" = l."posting_id"
    WHERE l."external" = 'PAYFAST' AND (${gte}::timestamptz IS NULL OR p."created_at" >= ${gte}::timestamptz) AND (${lte}::timestamptz IS NULL OR p."created_at" <= ${lte}::timestamptz) GROUP BY 1, 2`;
  const led = (kind: string) => toCents(lines.find((l) => l.kind === kind)?.total ?? 0);
  const idsOf = (kind: string) => (lines.find((l) => l.kind === kind)?.ids ?? []).map((x) => x.replace(/^topup:/, '')).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  const topUpFeeIds = (lines.find((l) => l.kind === 'PROVIDER_FEE')?.ids ?? []).filter((x) => x.startsWith('topup:')).map((x) => x.slice(6));
  const [pays, tops, feePays, feeTops, refs] = await Promise.all([
    prisma.payment.findMany({ where: { id: { in: [...idsOf('ORDER_PAID'), ...idsOf('UNALLOCATED_PAYMENT')] } }, select: { amount: true } }),
    prisma.walletTopUp.findMany({ where: { id: { in: idsOf('WALLET_TOP_UP') } }, select: { amount: true } }),
    prisma.payment.findMany({ where: { id: { in: idsOf('PROVIDER_FEE') } }, select: { feeAmount: true } }),
    prisma.walletTopUp.findMany({ where: { id: { in: topUpFeeIds } }, select: { feeAmount: true } }),
    prisma.refund.findMany({ where: { id: { in: idsOf('REFUND_PAID') } }, select: { amount: true, walletAmount: true } }),
  ]);
  const ledgerPayments = led('ORDER_PAID') + led('UNALLOCATED_PAYMENT');
  const sourceFees = sumBy(feePays, (p) => Math.abs(toCents(p.feeAmount))) + sumBy(feeTops, (p) => Math.abs(toCents(p.feeAmount)));
  const sourceRefunds = sumBy(refs, (r) => toCents(r.amount) - toCents(r.walletAmount));
  const rows = [
    { label: 'Card and EFT payments from customers', direction: 'In', source: sumBy(pays, (p) => toCents(p.amount)), ledger: ledgerPayments },
    { label: 'Wallet top-ups', direction: 'In', source: sumBy(tops, (p) => toCents(p.amount)), ledger: led('WALLET_TOP_UP') },
    { label: 'PayFast fees', direction: 'Out', source: sourceFees, ledger: led('PROVIDER_FEE') },
    { label: 'Refunds paid back through PayFast', direction: 'Out', source: sourceRefunds, ledger: led('REFUND_PAID') },
  ].map((r) => ({ ...r, difference: r.source - r.ledger }));
  const totals = { source: sumBy(rows, (r) => r.source), ledger: sumBy(rows, (r) => r.ledger), difference: sumBy(rows, (r) => r.difference) };
  return {
    basis: 'Compares what the payment, top-up, fee and refund records say with what the ledger recorded against PayFast for the same events. Every difference should be R0.00.',
    columns: [col('label', 'Item', 'text'), col('direction', 'Direction', 'text'), col('source', 'Payment records'), col('ledger', 'Ledger'), col('difference', 'Difference')],
    rows, totals, checks: rows.map((r) => check(`${r.label}: records equal ledger`, r.source, r.ledger)),
  };
}

export const REPORTS: ReportDef[] = [
  ...(['vendor', 'province', 'category', 'warehouse', 'retail-point'] as Dim[]).map((d): ReportDef => ({
    key: `sales-by-${d}`, title: `Sales by ${DIM_LABEL[d].toLowerCase()}`, description: `Delivered sales, refunds and commission for each ${DIM_LABEL[d].toLowerCase()}.`, group: 'Sales', vendor: d === 'category' || d === 'province', access: 'reports.read', run: (c) => salesByDim(d, c),
  })),
  { key: 'stock-value', title: 'Stock value', description: 'Units and value of the stock in each Martify warehouse.', group: 'Stock', vendor: true, access: 'reports.read', run: stockValue },
  { key: 'commissions', title: 'Commissions', description: 'Commission charged, taken back and net, with the VAT inside it.', group: 'Money', vendor: true, access: 'finance.read', run: commissionsReport },
  { key: 'delivery-costs', title: 'Delivery costs', description: 'Courier costs and Retail Point fees paid by Martify.', group: 'Money', vendor: false, access: 'finance.read', run: deliveryCosts },
  { key: 'returns-refunds', title: 'Returns and refunds', description: 'Every refund with its goods, delivery and destination.', group: 'Returns', vendor: true, access: 'reports.read', run: returnsRefunds },
  { key: 'payment-reconciliation', title: 'Payment reconciliation', description: 'Payment, top-up, fee and refund records against the ledger.', group: 'Money', vendor: false, access: 'finance.read', run: paymentReconciliation },
  { key: 'marketplace-profit', title: 'Marketplace profit', description: 'What Martify keeps, minus PayFast fees, Retail Point fees and courier costs.', group: 'Money', vendor: false, access: 'finance.read', run: profit },
];

export async function runReport(key: string, ctx: ReportContext): Promise<ReportResult | null> {
  const def = REPORTS.find((r) => r.key === key);
  if (!def) return null;
  const out = await def.run(ctx);
  return { key: def.key, title: def.title, description: def.description, from: ctx.from ?? null, to: ctx.to ?? null, generatedAt: formatSaDateTime(new Date()), ...out };
}

/** Rows and totals converted for the screen: money from cents to rand. */
export function reportJson(r: ReportResult) {
  const conv = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r.columns.find((c) => c.key === k)?.type === 'money' && typeof v === 'number' ? fromCents(v) : v]));
  return { ...r, rows: r.rows.map(conv), totals: conv(r.totals), checks: r.checks.map((c) => ({ ...c, report: fromCents(c.reportCents), source: fromCents(c.sourceCents) })), allChecksPass: r.checks.every((c) => c.ok) };
}
