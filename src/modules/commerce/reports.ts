import { z } from 'zod';
import type { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { CategoryTree } from '../catalogue/category-tree';
import { PAID_STATUSES, STATUS_LABEL, STATUS_ORDER } from './status';
import { YMD, dateRange } from './common';
import { toSaLocalInput } from '../../lib/datetime';
import { fromCents, toCents } from './pricing';
import { liveParcelMoney } from './views';

/**
 * Sales report from order lines. Dates are the order date. By default only sub-orders that were
 * paid count (not unpaid, failed or cancelled ones); cancelled units are taken out pro rata.
 */
export const salesQuery = z.object({
  from: z.string().regex(YMD, 'Use YYYY-MM-DD.').optional(),
  to: z.string().regex(YMD, 'Use YYYY-MM-DD.').optional(),
  vendor: z.string().max(120).optional(),
  category: z.string().max(120).optional(),
  status: z.enum(STATUS_ORDER as [OrderStatus, ...OrderStatus[]]).optional(),
  groupBy: z.enum(['day', 'month', 'vendor', 'category', 'status', 'product']).default('day'),
  format: z.enum(['json', 'csv']).default('json'),
});
export type SalesQuery = z.infer<typeof salesQuery>;

interface Row {
  key: string;
  label: string;
  /** Master orders (one per checkout). */
  orders: number;
  /** Parcels (vendor sub-orders). One order can have several. */
  parcels: number;
  units: number;
  grossSales: number;
  discounts: number;
  netSales: number;
  vatIncluded: number;
  commission: number;
  vendorEarnings: number;
}

export async function salesReport(q: SalesQuery, scopeVendorId?: string) {
  const tree = await CategoryTree.load();
  const where: Prisma.OrderItemWhereInput = { vendorOrder: { status: q.status ? q.status : { in: PAID_STATUSES } } };
  const range = dateRange(q.from, q.to);
  if (range) where.order = { createdAt: range };
  if (scopeVendorId) where.vendorOrder = { ...(where.vendorOrder as object), vendorId: scopeVendorId };
  else if (q.vendor) where.vendorOrder = { ...(where.vendorOrder as object), vendor: /^[0-9a-f-]{36}$/i.test(q.vendor) ? { id: q.vendor } : { slug: q.vendor } };
  if (q.category) {
    const cat = tree.bySlug.get(q.category);
    where.categoryId = { in: cat ? tree.descendantIds(cat.id, true) : [] };
  }
  const items = await prisma.orderItem.findMany({
    where,
    include: { vendorOrder: { select: { status: true, vendor: { select: { slug: true, businessName: true } } } }, order: { select: { id: true, createdAt: true } }, product: { select: { slug: true } } },
    take: 50_000,
  });
  const groups = new Map<string, Row & { orderIds: Set<string>; parcelIds: Set<string>; c: Record<string, number> }>();
  const keyOf = (i: (typeof items)[number]) => {
    const d = toSaLocalInput(i.order.createdAt);
    switch (q.groupBy) {
      case 'month': return [d.slice(0, 7), d.slice(0, 7)];
      case 'vendor': return [i.vendorOrder.vendor.slug, i.vendorOrder.vendor.businessName];
      case 'category': { const root = tree.root(i.categoryId); return [root?.slug ?? 'unknown', root?.name ?? 'Unknown']; }
      case 'status': return [i.vendorOrder.status, STATUS_LABEL[i.vendorOrder.status]];
      case 'product': return [i.product.slug, i.name];
      default: return [d.slice(0, 10), d.slice(0, 10)];
    }
  };
  for (const i of items) {
    const [key, label] = keyOf(i);
    const share = i.quantity ? (i.quantity - i.cancelledQty) / i.quantity : 0;
    const g = groups.get(key) ?? { key, label, orders: 0, parcels: 0, units: 0, grossSales: 0, discounts: 0, netSales: 0, vatIncluded: 0, commission: 0, vendorEarnings: 0, orderIds: new Set<string>(), parcelIds: new Set<string>(), c: { gross: 0, disc: 0, net: 0, vat: 0, com: 0, ven: 0 } };
    if (i.quantity - i.cancelledQty > 0) {
      g.orderIds.add(i.order.id);
      g.parcelIds.add(i.vendorOrderId);
    }
    g.units += i.quantity - i.cancelledQty;
    g.c.gross += Math.round(toCents(i.lineSubtotal) * share);
    g.c.disc += Math.round(toCents(i.couponDiscount) * share);
    g.c.net += Math.round(toCents(i.lineTotal) * share);
    g.c.vat += Math.round(toCents(i.vatAmount) * share);
    g.c.com += Math.round(toCents(i.commissionAmount) * share);
    g.c.ven += Math.round(toCents(i.vendorAmount) * share);
    groups.set(key, g);
  }
  const rows: Row[] = [...groups.values()]
    .map((g) => ({ key: g.key, label: g.label, orders: g.orderIds.size, parcels: g.parcelIds.size, units: g.units, grossSales: fromCents(g.c.gross), discounts: fromCents(g.c.disc), netSales: fromCents(g.c.net), vatIncluded: fromCents(g.c.vat), commission: fromCents(g.c.com), vendorEarnings: fromCents(g.c.ven) }))
    .sort((a, b) => (['day', 'month'].includes(q.groupBy) ? a.key.localeCompare(b.key) : b.netSales - a.netSales));
  const live = items.filter((i) => i.quantity - i.cancelledQty > 0);
  const allOrders = new Set(live.map((i) => i.order.id));
  const allParcels = new Set(live.map((i) => i.vendorOrderId));
  const sum = (f: (r: Row) => number) => Math.round(rows.reduce((s, r) => s + f(r) * 100, 0)) / 100;
  // Delivery fees belong to sub-orders, not lines: added to the totals only.
  const subWhere: Prisma.VendorOrderWhereInput = { status: q.status ? q.status : { in: PAID_STATUSES }, ...(range ? { order: { createdAt: range } } : {}), ...(scopeVendorId ? { vendorId: scopeVendorId } : {}) };
  const delivery = q.category ? null : await prisma.vendorOrder.aggregate({ where: subWhere, _sum: { deliveryFee: true } });
  return {
    filters: { from: q.from ?? null, to: q.to ?? null, vendor: scopeVendorId ? undefined : (q.vendor ?? null), category: q.category ?? null, status: q.status ?? null, groupBy: q.groupBy },
    rows,
    totals: {
      orders: allOrders.size, parcels: allParcels.size, units: sum((r) => r.units), grossSales: sum((r) => r.grossSales), discounts: sum((r) => r.discounts), netSales: sum((r) => r.netSales),
      vatIncluded: sum((r) => r.vatIncluded), commission: sum((r) => r.commission), vendorEarnings: sum((r) => r.vendorEarnings),
      deliveryFees: delivery ? Number(delivery._sum.deliveryFee ?? 0) : null,
    },
  };
}

export const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  // Quote, and neutralise spreadsheet formulas (=, +, -, @ at the start).
  const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function salesCsv(report: Awaited<ReturnType<typeof salesReport>>) {
  const head = ['Group', 'Orders', 'Parcels', 'Units', 'Gross sales', 'Discounts', 'Net sales', 'VAT included', 'Commission', 'Vendor earnings'];
  const lines = report.rows.map((r) => [r.label, r.orders, r.parcels, r.units, r.grossSales.toFixed(2), r.discounts.toFixed(2), r.netSales.toFixed(2), r.vatIncluded.toFixed(2), r.commission.toFixed(2), r.vendorEarnings.toFixed(2)]);
  const t = report.totals;
  lines.push(['Total', t.orders, t.parcels, t.units, t.grossSales.toFixed(2), t.discounts.toFixed(2), t.netSales.toFixed(2), t.vatIncluded.toFixed(2), t.commission.toFixed(2), t.vendorEarnings.toFixed(2)]);
  return [head, ...lines].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Figures for the vendor dashboard: last 30 days of paid sales, parcels waiting, rating. */
export async function vendorSalesSummary(vendorId: string, now = new Date()) {
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [paid, waiting, rating] = await Promise.all([
    prisma.vendorOrder.findMany({ where: { vendorId, status: { in: PAID_STATUSES }, createdAt: { gte: since } }, select: { status: true, total: true, deliveryFee: true, createdAt: true, items: { select: { quantity: true, cancelledQty: true, lineSubtotal: true, couponDiscount: true, vatAmount: true, lineTotal: true, commissionAmount: true, vendorAmount: true } } } }),
    prisma.vendorOrder.findMany({
      where: { vendorId, status: { in: ['PAYMENT_CONFIRMED', 'AWAITING_VENDOR_PROCESSING', 'PROCESSING'] } },
      include: { order: { select: { orderNumber: true } }, items: { select: { quantity: true, cancelledQty: true } } },
      orderBy: { createdAt: 'asc' },
      take: 10,
    }),
    prisma.product.aggregate({ where: { vendorId, reviewCount: { gt: 0 } }, _avg: { ratingAvg: true }, _sum: { reviewCount: true } }),
  ]);
  const byDay = new Map<string, number>();
  for (let i = 29; i >= 0; i--) byDay.set(toSaLocalInput(new Date(now.getTime() - i * 86_400_000)).slice(0, 10), 0);
  let gross = 0;
  for (const s of paid) {
    const c = toCents(liveParcelMoney(s).customerPaid);
    gross += c;
    const d = toSaLocalInput(s.createdAt).slice(0, 10);
    if (byDay.has(d)) byDay.set(d, byDay.get(d)! + c);
  }
  return {
    gross30: fromCents(gross),
    orders30: paid.length,
    toProcess: waiting.map((w) => ({
      id: w.id, subOrderNumber: w.subOrderNumber, orderNumber: w.order.orderNumber, status: w.status, statusLabel: STATUS_LABEL[w.status],
      units: w.items.reduce((n, i) => n + i.quantity - i.cancelledQty, 0), total: Number(w.total), createdAt: w.createdAt.toISOString(),
    })),
    dailySales: [...byDay].map(([date, c]) => ({ date, amount: fromCents(c) })),
    rating: Math.round(Number(rating._avg.ratingAvg ?? 0) * 10) / 10,
    reviewCount: rating._sum.reviewCount ?? 0,
  };
}
