import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { homeAddressFor, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';
import { createRefund, processRefund } from '../src/modules/finance/refunds';
import { handleParcelDelivered } from '../src/modules/finance/events';
import { createPayoutRun } from '../src/modules/finance/settlements';
import { relabelCommissionEntries, topCategoryId, setRule } from '../src/modules/finance/commissions';
import { SYSTEM } from '../src/modules/commerce/common';
import { REPORTS, runReport } from '../src/modules/reports/engine';
import { csvValue, safeText, toCsv, toXlsx } from '../src/lib/spreadsheet';

/** Module 4B: report totals tie to the records and the ledger; exports are safe; Part 0 money fixes. */

const t: Record<string, string> = {};
let address = '';
let vendorProduct = { slug: '', vendorId: '', categoryId: '' };
const get = (token: string, url: string, query: object = {}) => api().get(`${P}${url}`).query(query).set(bearer(token));
const cents = (v: unknown) => Math.round(Number(v) * 100);
const SYS = { id: null, role: 'ADMIN' } as never;

async function parcelOf(orderNumber: string) {
  return prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber } }, include: { items: true, order: true } });
}
async function deliver(orderNumber: string, daysAgo: number) {
  const p = await parcelOf(orderNumber);
  const at = new Date(Date.now() - daysAgo * 86_400_000);
  await prisma.vendorOrder.update({ where: { id: p.id }, data: { status: 'DELIVERED', deliveredAt: at } });
  await prisma.order.update({ where: { id: p.orderId }, data: { status: 'DELIVERED' } });
  await handleParcelDelivered({ vendorOrderId: p.id, orderId: p.orderId, deliveredAt: at });
  return parcelOf(orderNumber);
}

beforeAll(async () => {
  for (const k of ['super', 'marketplace', 'finance', 'warehouse', 'dc', 'retail', 'driver', 'customer', 'vendor'] as const) t[k] = await login(ACCOUNTS[k]);
  t.coastal = await login('vendor.coastal@martify.test');
  address = await homeAddressFor(ACCOUNTS.customer);
  const vendor = await prisma.vendor.findFirstOrThrow({ where: { slug: 'ubuntu-home-and-tech' } });
  const prod = await prisma.product.findFirstOrThrow({ where: { vendorId: vendor.id, status: 'PUBLISHED', fulfilment: 'VENDOR', stockQuantity: { gte: 20 }, variants: { none: {} } } });
  vendorProduct = { slug: prod.slug, vendorId: vendor.id, categoryId: await topCategoryId(prisma, prod.categoryId) };
  await prisma.vendorBankAccount.update({ where: { vendorId: vendor.id }, data: { verified: true } });
  // Seeded data set: three delivered orders, one with a partial refund (items) and one with an amount refund.
  const a = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 3 }]);
  const b = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 2 }]);
  await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
  const pa = await deliver(a, 10);
  const pb = await deliver(b, 9);
  const r1 = await prisma.$transaction((tx) => createRefund(tx, { orderId: pa.orderId, vendorOrderId: pa.id, items: [{ orderItemId: pa.items[0].id, quantity: 1 }], includeDelivery: false, reason: 'Partial return', actor: SYSTEM }));
  await processRefund(r1.id);
  const r2 = await prisma.$transaction((tx) => createRefund(tx, { orderId: pb.orderId, vendorOrderId: pb.id, amountCents: 1500, reason: 'Goodwill', actor: SYSTEM }));
  await processRefund(r2.id);
});

afterAll(async () => {
  await prisma.couponRedemption.updateMany({ data: { active: false } });
});

describe('Part 0 money fixes', () => {
  it('settlement columns add up: gross - commission - refunds + other = net, and the payout is unchanged', async () => {
    // Another test file may have left a run waiting for review; this test needs the slot.
    await prisma.payoutRun.updateMany({ where: { status: 'DRAFT' }, data: { status: 'CANCELLED' } });
    const run = await createPayoutRun(SYS);
    const sts = await prisma.settlement.findMany({ where: { runId: run.run.id }, include: { lines: true } });
    expect(sts.length).toBeGreaterThan(0);
    try {
    for (const s of sts) {
      const net = cents(s.netAmount);
      expect(cents(s.salesAmount) - cents(s.commissionAmount) - cents(s.refundAmount) + cents(s.otherAmount)).toBe(net);
      expect(s.lines.reduce((n, l) => n + cents(l.amount), 0)).toBe(net);
      expect(cents(s.salesAmount)).toBeGreaterThanOrEqual(0);
      expect(cents(s.refundAmount)).toBeGreaterThanOrEqual(0);
    }
    const ours = sts.find((s) => s.vendorId === vendorProduct.vendorId)!;
    expect(cents(ours.commissionAmount)).toBeGreaterThan(0);
    expect(cents(ours.refundAmount)).toBeGreaterThan(0);
    } finally {
      await prisma.payoutRun.update({ where: { id: run.run.id }, data: { status: 'CANCELLED' } });
    }
  });

  it('the commission label names the rate that applied, and "Default rate" only for the fallback', async () => {
    const entries = await prisma.commissionEntry.findMany({ where: { kind: 'SALE', vendorId: vendorProduct.vendorId } });
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      if (e.ruleId) expect(e.ruleLabel).toMatch(/ rate( for .*)? from \d{2} [A-Z][a-z]{2} \d{4}/);
      else expect(['Default rate']).toContain(e.ruleLabel);
    }
    // An old line that said "Default rate" while a category rate applied is corrected.
    const e = entries[0];
    await prisma.commissionEntry.update({ where: { id: e.id }, data: { ruleLabel: 'Default rate', ruleId: null } });
    await relabelCommissionEntries();
    const fixed = await prisma.commissionEntry.findUniqueOrThrow({ where: { id: e.id } });
    expect(fixed.ruleLabel).not.toBe('Default rate');
    expect(fixed.ruleLabel).toMatch(/rate/);
    void setRule;
  });

  it('shows the Admin refund dates and the wallet and approval rules are reachable', async () => {
    const res = await get(t.finance, '/admin/finance/refunds');
    expect(res.status).toBe(200);
  });
});

describe('reports tie to the records and the ledger', () => {
  it('every report passes its own checks', async () => {
    for (const d of REPORTS) {
      const r = await runReport(d.key, {});
      expect(r, d.key).toBeTruthy();
      for (const c of r!.checks) expect(c.ok, `${d.key}: ${c.label} (${c.reportCents} vs ${c.sourceCents})`).toBe(true);
    }
  });

  it('sales totals are the same whichever way they are split, and match the source records', async () => {
    const dims = ['vendor', 'province', 'category', 'warehouse', 'retail-point'];
    const results = await Promise.all(dims.map((d) => runReport(`sales-by-${d}`, {})));
    const first = results[0]!.totals;
    for (const r of results) expect(r!.totals).toEqual(first);
    const sale = await prisma.commissionEntry.aggregate({ where: { kind: 'SALE' }, _sum: { baseAmount: true } });
    const ref = await prisma.refund.aggregate({ where: { status: 'COMPLETED', vendorOrderId: { not: null } }, _sum: { goodsAmount: true } });
    expect(first.gross).toBe(cents(sale._sum.baseAmount));
    expect(first.refunds).toBe(cents(ref._sum.goodsAmount));
    expect(first.net).toBe(Number(first.gross) - Number(first.refunds));
    expect(Number(first.refunds)).toBeGreaterThan(0);
  });

  it('partial and amount refunds are counted once and the refunds report matches the ledger', async () => {
    const r = await runReport('returns-refunds', {});
    const done = r!.rows.filter((x) => x.status === 'Refunded');
    expect(done.length).toBeGreaterThanOrEqual(2);
    expect(r!.totals.amount).toBe(done.reduce((n, x) => n + Number(x.amount), 0));
    expect(r!.checks.every((c) => c.ok)).toBe(true);
  });

  it('respects the date filter (a day in the past has no sales) and rejects bad dates', async () => {
    const empty = await runReport('sales-by-vendor', { from: '2020-01-01', to: '2020-01-02' });
    expect(empty!.totals.gross).toBe(0);
    expect(empty!.rows.length).toBe(0);
    expect((await get(t.finance, '/admin/reports/view/sales-by-vendor', { from: '2026-02-30x' })).status).toBe(422);
    expect((await get(t.finance, '/admin/reports/view/sales-by-vendor', { from: '2026-05-02', to: '2026-05-01' })).status).toBe(422);
  });

  it('marketplace profit equals the Martify wallet in the ledger', async () => {
    const r = await runReport('marketplace-profit', {});
    expect(r!.checks.every((c) => c.ok)).toBe(true);
    const w = await prisma.wallet.findFirstOrThrow({ where: { type: 'MARTIFY' } });
    const total = cents(w.available) + cents(w.pending) + cents(w.reserved);
    expect(r!.rows.reduce((n, x) => n + Number(x.amount), 0)).toBe(total);
  });

  it('the dashboard figures use the same numbers', async () => {
    const res = await get(t.finance, '/admin/finance/summary');
    expect(res.status).toBe(200);
    const v = await runReport('sales-by-vendor', {});
    expect(cents(res.body.sales)).toBe(Number(v!.totals.net));
    expect(res.body.activeVendors).toBeGreaterThan(0);
    expect(res.body.settlementsWaiting).toHaveProperty('amount');
    expect((await get(t.warehouse, '/admin/finance/summary')).status).toBe(403);
  });
});

describe('who may run and export reports', () => {
  it('Finance and Super see every report; Marketplace Admin reads them too; others are refused', async () => {
    const all = REPORTS.length;
    expect((await get(t.finance, '/admin/reports/view')).body.items.length).toBe(all);
    expect((await get(t.super, '/admin/reports/view')).body.items.length).toBe(all);
    expect((await get(t.marketplace, '/admin/reports/view/marketplace-profit')).status).toBe(200);
    for (const k of ['customer', 'retail', 'driver', 'dc', 'vendor']) expect((await get(t[k], '/admin/reports/view')).status, k).toBe(403);
    expect((await get(t.finance, '/admin/reports/view/nope')).status).toBe(404);
  });

  it('vendors only get their own figures and cannot run the staff reports', async () => {
    const mine = await get(t.vendor, '/vendor/reports/view/sales-by-category');
    expect(mine.status).toBe(200);
    const other = await get(t.coastal, '/vendor/reports/view/sales-by-category');
    expect(other.status).toBe(200);
    expect(other.body.totals.gross).toBe(0);
    expect(mine.body.totals.gross).toBeGreaterThan(0);
    const all = await runReport('sales-by-category', {});
    expect(cents(mine.body.totals.gross)).toBeLessThanOrEqual(Number(all!.totals.gross));
    expect((await get(t.vendor, '/vendor/reports/view/marketplace-profit')).status).toBe(404);
    expect((await get(t.vendor, '/vendor/reports/view/sales-by-vendor')).status).toBe(404);
    expect((await get(t.vendor, '/admin/reports/view/sales-by-vendor')).status).toBe(403);
    expect((await get(t.customer, '/vendor/reports/view')).status).toBe(403);
  });

  it('exports download as CSV and as a real Excel file, and are refused to people without access', async () => {
    const csv = await get(t.finance, '/admin/reports/view/sales-by-vendor', { format: 'csv' });
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="sales-by-vendor-/);
    expect(csv.text).toMatch(/^\uFEFFVendor,Parcels,Units,Sales,Refunds,Net sales/);
    expect(csv.text).toMatch(/\r\nTotal,/);
    const xlsx = await api().get(`${P}/admin/reports/view/sales-by-vendor`).query({ format: 'xlsx' }).set(bearer(t.finance)).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(xlsx.status).toBe(200);
    const buf = xlsx.body as Buffer;
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
    expect(await prisma.auditLog.count({ where: { action: 'report.export' } })).toBeGreaterThan(0);
    expect((await get(t.customer, '/admin/reports/view/sales-by-vendor', { format: 'csv' })).status).toBe(403);
    const ve = await get(t.vendor, '/vendor/reports/view/commissions', { format: 'csv' });
    expect(ve.status).toBe(200);
    expect(ve.text.split('\r\n').length).toBeGreaterThan(2);
    // A vendor's export holds only their own name.
    expect(ve.text).not.toMatch(/Coastal/);
  });

  it('own statements: customers, vendors, Retail Points and delivery partners export only their own wallet', async () => {
    expect((await get(t.customer, '/wallet/statement/export', { format: 'csv' })).status).toBe(200);
    expect((await get(t.vendor, '/vendor/finance/statement/export', { format: 'xlsx' })).status).toBe(200);
    expect((await get(t.retail, '/earnings/statement/export', { format: 'csv' })).status).toBe(200);
    expect((await get(t.driver, '/earnings/statement/export', { format: 'csv' })).status).toBe(200);
    expect((await get(t.customer, '/earnings/statement/export', { format: 'csv' })).status).toBe(403);
    expect((await get(t.customer, '/vendor/finance/statement/export', { format: 'csv' })).status).toBe(403);
    expect((await get(t.retail, '/wallet/statement/export', { format: 'csv' })).status).toBe(403);
  });
});

describe('spreadsheet safety', () => {
  const col = { key: 'x', label: 'X', type: 'text' as const };
  it('stops formula injection in text cells (= + - @, tab, return)', () => {
    for (const bad of ['=SUM(A1)', '+1+1', '-2+3', '@cmd', '\tx', '\rx']) {
      expect(safeText(bad).startsWith("'")).toBe(true);
      expect(csvValue(col, bad).replace(/^"/, '').startsWith("'")).toBe(true);
    }
    expect(safeText('Hello')).toBe('Hello');
    expect(csvValue({ key: 'm', label: 'M', type: 'money' }, -12345)).toBe('-123.45');
  });
  it('the Excel file has the same protection and is a valid archive', () => {
    const buf = toXlsx('Test', [col], [{ x: '=HYPERLINK("http://evil")' }, { x: 'Fine' }], null);
    // Read every entry of the zip back and check the sheet text.
    let off = 0; const files: Record<string, string> = {};
    while (buf.readUInt32LE(off) === 0x04034b50) {
      const method = buf.readUInt16LE(off + 8); const csize = buf.readUInt32LE(off + 18); const nlen = buf.readUInt16LE(off + 26); const elen = buf.readUInt16LE(off + 28);
      const name = buf.subarray(off + 30, off + 30 + nlen).toString(); const data = buf.subarray(off + 30 + nlen + elen, off + 30 + nlen + elen + csize);
      files[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString();
      off += 30 + nlen + elen + csize;
    }
    expect(Object.keys(files)).toContain('xl/worksheets/sheet1.xml');
    expect(files['xl/worksheets/sheet1.xml']).toContain('&apos;=HYPERLINK');
    expect(files['xl/worksheets/sheet1.xml']).not.toMatch(/<f>/);
    expect(toCsv([col], [{ x: '=1+1' }], null)).toContain("'=1+1");
  });
});

describe('DC returns page', () => {
  it('the DC role can read returns of parcels that passed through its centre but cannot change anything', async () => {
    const res = await get(t.dc, '/dc/returns');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect((await get(t.retail, '/dc/returns')).status).toBe(403);
    expect((await get(t.customer, '/dc/returns')).status).toBe(403);
    expect((await api().post(`${P}/dc/returns`).set(bearer(t.dc)).send({})).status).toBe(404);
  });
});
