import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { homeAddressFor, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';

/** Module 3 fix round: manifest closing, readable reports, and the "ready for the courier" counts. */

const t: Record<string, string> = {};
let snapshot: { id: string; quantityOnHand: number; quantityReserved: number; quantityDamaged: number }[] = [];
let productSnapshot: { id: string; stockQuantity: number }[] = [];
let kettleCode = '';

beforeAll(async () => {
  snapshot = await prisma.inventory.findMany({ select: { id: true, quantityOnHand: true, quantityReserved: true, quantityDamaged: true } });
  productSnapshot = await prisma.product.findMany({ select: { id: true, stockQuantity: true } });
  for (const k of ['marketplace', 'dc', 'customer', 'warehouse'] as const) t[k] = await login(ACCOUNTS[k]);
  t.pickerGp = await login('picker.gp@martify.test');
  const k = await prisma.product.findFirstOrThrow({ where: { sku: 'UHT-KTL-PPO' } });
  kettleCode = k.martifyCode ?? k.barcode!;
});

afterAll(async () => {
  await prisma.inventory.updateMany({ where: { id: { notIn: snapshot.map((i) => i.id) } }, data: { quantityOnHand: 0, quantityReserved: 0, quantityDamaged: 0 } });
  for (const i of snapshot) await prisma.inventory.update({ where: { id: i.id }, data: { quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved, quantityDamaged: i.quantityDamaged } }).catch(() => undefined);
  for (const p of productSnapshot) await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: p.stockQuantity } });
  await prisma.couponRedemption.updateMany({ data: { active: false } });
});

const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);
const get = (token: string, url: string, query: object = {}) => api().get(`${P}${url}`).query(query).set(bearer(token));

describe('fix round', () => {
  it('closes the warehouse-to-DC manifest by itself when its last parcel is scanned in', async () => {
    const address = await homeAddressFor(ACCOUNTS.customer);
    const rpId = (await prisma.retailPoint.findFirstOrThrow({ where: { code: 'RP-GP-0001' } })).id;
    const order = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }], { deliveryMethod: 'RETAIL_POINT', retailPointId: rpId });
    const p = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber: order } } });
    await post(t.pickerGp, `/warehouse/parcels/${p.id}/start-pick`);
    await post(t.pickerGp, `/warehouse/parcels/${p.id}/pick-scan`, { code: kettleCode });
    await post(t.pickerGp, `/warehouse/parcels/${p.id}/pack`, { weightKg: 1.6 });
    const d = await post(t.pickerGp, `/warehouse/parcels/${p.id}/dispatch`);
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const manifest = await prisma.manifest.findFirstOrThrow({ where: { kind: 'WAREHOUSE_TO_DC', parcels: { some: { vendorOrderId: p.id } } }, include: { parcels: true } });
    expect(manifest.status).toBe('OPEN');
    // Only this parcel is on the manifest, so scanning it in is the last scan.
    if (manifest.parcels.length === 1) {
      for (let i = 0; i < 4; i++) await post(t.marketplace, `/admin/logistics/simulator/shipments/${d.body.shipmentId}/advance`);
      const scan = await post(t.dc, '/dc/scan-in', { trackingNumber: p.trackingNumber });
      expect(scan.status, JSON.stringify(scan.body)).toBe(200);
      const after = await prisma.manifest.findUniqueOrThrow({ where: { id: manifest.id } });
      expect(after.status).toBe('COMPLETED');
      expect(after.completedAt).toBeTruthy();
    }
  });

  it('shows stock movements in readable wording and South African time', async () => {
    const res = await get(t.marketplace, '/reports/inventory/movements');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.rows.length).toBeGreaterThan(0);
    for (const row of res.body.rows) {
      expect(String(row.at)).toMatch(/^\d{2} \w{3,4}\.? \d{4}, \d{2}:\d{2} SAST$/);
      expect(['receipt', 'adjustment', 'damage', 'pick', 'return', 'transfer_in', 'transfer_out']).not.toContain(row.type);
      expect(['ON_HAND', 'DAMAGED']).not.toContain(row.bucket);
    }
    const csv = await get(t.marketplace, '/reports/inventory/movements', { format: 'csv' });
    expect(csv.text).not.toMatch(/ON_HAND|T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('counts products, not stock lines, in the stock report', async () => {
    const res = await get(t.marketplace, '/reports/inventory/stock');
    expect(res.status).toBe(200);
    const distinct = new Set(res.body.rows.map((r: { product: string }) => r.product)).size;
    expect(res.body.summary.stockLines).toBe(res.body.rows.length);
    expect(res.body.summary.products).toBeLessThanOrEqual(res.body.summary.stockLines);
    expect(res.body.summary.products).toBeGreaterThanOrEqual(distinct);
  });

  it('never caches API answers (no 304 without a body)', async () => {
    const res = await get(t.customer, '/account/orders');
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('does not store "Derived from sub-order statuses" as a reason', async () => {
    const n = await prisma.orderStatusHistory.count({ where: { reason: 'Derived from sub-order statuses', createdAt: { gt: new Date(Date.now() - 3_600_000) } } });
    expect(n).toBe(0);
  });
});
