import { z } from 'zod';
import type { Request } from 'express';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { forbidden, notFound } from '../../lib/errors';
import { csvCell } from '../commerce/reports';
import { inTransitUnits } from './stock-views';
import { movementRows, movementWhere } from './warehouse-routes';
import { scopeFor } from './scope';
import { SA_TIME_ZONE } from '../../lib/datetime';

/** Inventory and logistics reports with CSV download. Each person only sees their own warehouse or Retail Point; admins and finance see all. */
export const inventoryReportRoutes = secureRouter('/reports/inventory');
const access = perm('reports.inventory', 'logistics.manage');

const query = z.object({
  format: z.enum(['json', 'csv']).default('json'),
  warehouseId: z.string().uuid().optional(),
  retailPointId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
type Q = z.infer<typeof query>;

interface Report {
  title: string;
  columns: { key: string; label: string }[];
  rows: Record<string, string | number | null>[];
  summary: Record<string, number | string | null>;
}

const range = (from?: string, to?: string) => (from || to ? { ...(from ? { gte: new Date(`${from}T00:00:00.000+02:00`) } : {}), ...(to ? { lte: new Date(`${to}T23:59:59.999+02:00`) } : {}) } : undefined);

async function reportScope(req: Request) {
  const s = await scopeFor(req);
  // Admin and finance roles that can read sales reports see every location.
  if (req.user!.permissions.has('reports.read')) s.all = true;
  return s;
}

async function warehouseIds(req: Request, requested?: string) {
  const s = await reportScope(req);
  if (requested) {
    if (!s.all && !s.warehouseIds.includes(requested)) throw notFound('Warehouse');
    return [requested];
  }
  if (!s.all && !s.warehouseIds.length) throw forbidden('This report is for warehouse staff and administrators.');
  return s.all ? (await prisma.warehouse.findMany({ select: { id: true } })).map((w) => w.id) : s.warehouseIds;
}

const REPORTS: Record<string, (req: Request, q: Q) => Promise<Report>> = {
  async stock(req, q) {
    const ids = await warehouseIds(req, q.warehouseId);
    const rows = await prisma.inventory.findMany({ where: { warehouseId: { in: ids } }, include: { product: { select: { name: true, sku: true } }, variant: { select: { sku: true } }, warehouse: { select: { code: true } } } });
    const transit = await inTransitUnits(ids);
    const map = new Map<string, Record<string, string | number | null>>();
    for (const r of rows) {
      const k = `${r.warehouseId}|${r.productId}|${r.variantId ?? ''}`;
      const x = map.get(k) ?? { warehouse: r.warehouse.code, product: r.product.name, sku: r.variant?.sku ?? r.product.sku, onHand: 0, reserved: 0, available: 0, damaged: 0, incoming: 0 };
      x.onHand = Number(x.onHand) + r.quantityOnHand; x.reserved = Number(x.reserved) + r.quantityReserved; x.damaged = Number(x.damaged) + r.quantityDamaged;
      x.available = Math.max(0, Number(x.onHand) - Number(x.reserved));
      map.set(k, x);
    }
    for (const t of transit) { const x = map.get(`${t.toWarehouseId}|${t.productId}|${t.variantId ?? ''}`); if (x) x.incoming = Number(x.incoming) + t.units; }
    const list = [...map.values()].sort((a, b) => String(a.warehouse).localeCompare(String(b.warehouse)) || String(a.product).localeCompare(String(b.product)));
    const sum = (k: string) => list.reduce((n, r) => n + Number(r[k]), 0);
    return {
      title: 'Stock by warehouse',
      columns: [{ key: 'warehouse', label: 'Warehouse' }, { key: 'product', label: 'Product' }, { key: 'sku', label: 'SKU' }, { key: 'onHand', label: 'On hand' }, { key: 'reserved', label: 'Reserved' }, { key: 'available', label: 'Available' }, { key: 'damaged', label: 'Damaged' }, { key: 'incoming', label: 'In transit to here' }],
      rows: list, summary: { products: new Set(rows.map((x) => x.productId)).size, stockLines: list.length, onHand: sum('onHand'), reserved: sum('reserved'), available: sum('available'), damaged: sum('damaged'), inTransit: transit.filter((t) => ids.includes(t.toWarehouseId)).reduce((n, t) => n + t.units, 0) },
    };
  },
  async movements(req, q) {
    const ids = await warehouseIds(req, q.warehouseId);
    const rows = await movementRows(movementWhere(ids, { from: q.from, to: q.to }), 0, 5000);
    return {
      title: 'Stock movements',
      columns: [{ key: 'at', label: 'When' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'product', label: 'Product' }, { key: 'sku', label: 'SKU' }, { key: 'type', label: 'Type' }, { key: 'bucket', label: 'Counter' }, { key: 'quantity', label: 'Change' }, { key: 'before', label: 'Before' }, { key: 'after', label: 'After' }, { key: 'reason', label: 'Reason' }, { key: 'reference', label: 'Reference' }, { key: 'by', label: 'By' }],
      rows: rows.map((m) => ({ at: m.at, warehouse: m.warehouse, product: m.product, sku: m.sku, type: m.type, bucket: m.bucket, quantity: m.quantity, before: m.before, after: m.after, reason: m.reason, reference: m.reference, by: m.by })), summary: { movements: rows.length },
    };
  },
  async inbound(req, q) {
    const ids = await warehouseIds(req, q.warehouseId);
    const created = range(q.from, q.to);
    const ships = await prisma.inboundShipment.findMany({ where: { warehouseId: { in: ids }, status: { in: ['RECEIVED', 'RECEIVED_WITH_DIFFERENCES'] }, ...(created ? { completedAt: created } : {}) }, include: { vendor: { select: { businessName: true } }, warehouse: { select: { code: true } }, items: { include: { product: { select: { name: true, sku: true } } } } }, orderBy: { completedAt: 'desc' } });
    const rows = ships.flatMap((s) => s.items.map((i) => ({ reference: s.reference, vendor: s.vendor.businessName, warehouse: s.warehouse.code, completed: s.completedAt?.toISOString() ?? null, product: i.product.name, sku: i.product.sku, expected: i.expectedQty, received: i.receivedQty, damaged: i.damagedQty, short: Math.max(0, i.expectedQty - i.receivedQty - i.damagedQty), extra: Math.max(0, i.receivedQty + i.damagedQty - i.expectedQty), accuracyPct: Math.round((Math.min(i.receivedQty, i.expectedQty) / i.expectedQty) * 1000) / 10 })));
    const expected = rows.reduce((n, r) => n + r.expected, 0);
    const good = rows.reduce((n, r) => n + Math.min(r.received, r.expected), 0);
    return {
      title: 'Inbound accuracy',
      columns: [{ key: 'reference', label: 'Delivery' }, { key: 'vendor', label: 'Vendor' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'completed', label: 'Completed' }, { key: 'product', label: 'Product' }, { key: 'sku', label: 'SKU' }, { key: 'expected', label: 'Expected' }, { key: 'received', label: 'Received good' }, { key: 'damaged', label: 'Damaged' }, { key: 'short', label: 'Short' }, { key: 'extra', label: 'Extra' }, { key: 'accuracyPct', label: 'Accuracy %' }],
      rows, summary: { deliveries: ships.length, expected, receivedGood: good, accuracyPct: expected ? Math.round((good / expected) * 1000) / 10 : null },
    };
  },
  async transfers(req, q) {
    const ids = await warehouseIds(req, q.warehouseId);
    const when = range(q.from, q.to);
    const rows = await prisma.stockTransfer.findMany({ where: { OR: [{ fromWarehouseId: { in: ids } }, { toWarehouseId: { in: ids } }], ...(when ? { requestedAt: when } : {}) }, include: { from: { select: { code: true } }, to: { select: { code: true } }, items: true }, orderBy: { requestedAt: 'desc' } });
    const list = rows.map((t) => ({ reference: t.reference, from: t.from.code, to: t.to.code, status: t.status, requested: t.requestedAt.toISOString(), dispatched: t.dispatchedAt?.toISOString() ?? null, received: t.receivedAt?.toISOString() ?? null, requestedUnits: t.items.reduce((n, i) => n + i.quantity, 0), sentUnits: t.items.reduce((n, i) => n + i.dispatchedQty, 0), receivedUnits: t.items.reduce((n, i) => n + i.receivedQty, 0), damagedUnits: t.items.reduce((n, i) => n + i.damagedQty, 0) }));
    return {
      title: 'Stock transfers',
      columns: [{ key: 'reference', label: 'Transfer' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'status', label: 'Status' }, { key: 'requested', label: 'Requested' }, { key: 'dispatched', label: 'Sent' }, { key: 'received', label: 'Received' }, { key: 'requestedUnits', label: 'Units asked' }, { key: 'sentUnits', label: 'Units sent' }, { key: 'receivedUnits', label: 'Units received' }, { key: 'damagedUnits', label: 'Units damaged' }],
      rows: list, summary: { transfers: list.length, inTransit: list.filter((t) => t.status === 'IN_TRANSIT').length },
    };
  },
  async 'retail-points'(req, q) {
    const s = await reportScope(req);
    if (!s.all && !s.retailPointIds.length) throw forbidden('This report is for Retail Point staff and administrators.');
    let ids = s.all ? (await prisma.retailPoint.findMany({ select: { id: true } })).map((r) => r.id) : s.retailPointIds;
    if (q.retailPointId) {
      if (!ids.includes(q.retailPointId)) throw notFound('Retail Point');
      ids = [q.retailPointId];
    }
    const when = range(q.from, q.to);
    const fees = await prisma.retailPointFee.findMany({ where: { retailPointId: { in: ids }, ...(when ? { createdAt: when } : {}) }, include: { retailPoint: { select: { code: true, name: true } } }, orderBy: { createdAt: 'desc' } });
    const subs = await prisma.vendorOrder.findMany({ where: { id: { in: fees.map((f) => f.vendorOrderId).filter((x): x is string => !!x) } }, select: { id: true, trackingNumber: true } });
    const rows = fees.map((f) => ({ retailPoint: f.retailPoint.code, name: f.retailPoint.name, type: f.type === 'COLLECTION' ? 'Collection' : 'Return', trackingNumber: subs.find((x) => x.id === f.vendorOrderId)?.trackingNumber ?? null, amount: Number(f.amount), at: f.createdAt.toISOString() }));
    return {
      title: 'Retail Point collections and returns',
      columns: [{ key: 'retailPoint', label: 'Retail Point' }, { key: 'name', label: 'Name' }, { key: 'type', label: 'Type' }, { key: 'trackingNumber', label: 'Parcel' }, { key: 'amount', label: 'Fee (R)' }, { key: 'at', label: 'When' }],
      rows, summary: { collections: rows.filter((r) => r.type === 'Collection').length, returns: rows.filter((r) => r.type === 'Return').length, totalFees: Math.round(rows.reduce((n, r) => n + r.amount, 0) * 100) / 100 },
    };
  },
};

// ───────────────────────────── readable wording (reports are read by people, not by code)

const MOVEMENT_TYPE: Record<string, string> = { receipt: 'Received from vendor', adjustment: 'Stock adjustment', damage: 'Marked damaged', pick: 'Picked for an order', return: 'Customer return', transfer_in: 'Transfer in', transfer_out: 'Transfer out' };
const BUCKET: Record<string, string> = { ON_HAND: 'Good stock', DAMAGED: 'Damaged stock' };
const TRANSFER_STATUS: Record<string, string> = { REQUESTED: 'Requested', APPROVED: 'Approved', IN_TRANSIT: 'In transit', RECEIVED: 'Received', RECEIVED_WITH_DIFFERENCES: 'Received with differences', REJECTED: 'Rejected', CANCELLED: 'Cancelled' };
const sastTime = (v: unknown) => {
  if (typeof v !== 'string' || !v) return v ?? null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-ZA', { timeZone: SA_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} SAST`;
};
const READABLE: Record<string, { dates: string[]; words?: Record<string, Record<string, string>> }> = {
  movements: { dates: ['at'], words: { type: MOVEMENT_TYPE, bucket: BUCKET } },
  inbound: { dates: ['completed'] },
  transfers: { dates: ['requested', 'dispatched', 'received'], words: { status: TRANSFER_STATUS } },
  'retail-points': { dates: ['at'] },
};
export function readable(name: string, report: Report): Report {
  const cfg = READABLE[name];
  if (!cfg) return report;
  return { ...report, rows: report.rows.map((row) => {
    const out = { ...row };
    for (const k of cfg.dates) if (k in out) out[k] = sastTime(out[k]) as string | null;
    for (const [k, map] of Object.entries(cfg.words ?? {})) if (typeof out[k] === 'string') out[k] = map[out[k] as string] ?? (out[k] as string);
    return out;
  }) };
}

inventoryReportRoutes.get('/:report', access, validate(query, 'query'), asyncHandler(async (req, res) => {
  const name = String(req.params.report);
  const build = REPORTS[name];
  if (!build) throw notFound('Report');
  const q = req.query as unknown as Q;
  const report = readable(name, await build(req, q));
  if (q.format === 'csv') {
    const lines = [report.columns.map((c) => csvCell(c.label)).join(','), ...report.rows.map((r) => report.columns.map((c) => csvCell(r[c.key])).join(','))];
    res.type('text/csv; charset=utf-8').setHeader('Content-Disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(`${lines.join('\r\n')}\r\n`);
    return;
  }
  res.json(report);
}));
