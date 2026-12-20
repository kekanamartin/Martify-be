import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { homeAddressFor, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';
import { routeRegistry } from '../src/lib/router';

/** Module 3: manifests, missing parcels and the access rules of every new route. */

const t: Record<string, string> = {};
let snapshot: { id: string; quantityOnHand: number; quantityReserved: number; quantityDamaged: number }[] = [];
let productSnapshot: { id: string; stockQuantity: number }[] = [];
let kettleCode = '';

beforeAll(async () => {
  snapshot = await prisma.inventory.findMany({ select: { id: true, quantityOnHand: true, quantityReserved: true, quantityDamaged: true } });
  productSnapshot = await prisma.product.findMany({ select: { id: true, stockQuantity: true } });
  for (const k of ['marketplace', 'dc', 'retail', 'customer'] as const) t[k] = await login(ACCOUNTS[k]);
  t.pickerGp = await login('picker.gp@martify.test');
  t.dcKzn = await login('dc.kzn@martify.test');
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

describe('distribution centre manifest with a missing parcel', () => {
  it('flags the parcel that did not arrive and lets the DC resolve it', async () => {
    const address = await homeAddressFor(ACCOUNTS.customer);
    const rpId = (await prisma.retailPoint.findFirstOrThrow({ where: { code: 'RP-GP-0001' } })).id;
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const order = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }], { deliveryMethod: 'RETAIL_POINT', retailPointId: rpId });
      const p = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber: order } } });
      await post(t.pickerGp, `/warehouse/parcels/${p.id}/start-pick`);
      await post(t.pickerGp, `/warehouse/parcels/${p.id}/pick-scan`, { code: kettleCode });
      await post(t.pickerGp, `/warehouse/parcels/${p.id}/pack`, { weightKg: 1.6 });
      const d = await post(t.pickerGp, `/warehouse/parcels/${p.id}/dispatch`);
      expect(d.status, JSON.stringify(d.body)).toBe(201);
      ids.push(p.id);
    }
    const [a, b] = await Promise.all(ids.map((id) => prisma.vendorOrder.findUniqueOrThrow({ where: { id }, include: { shipments: true } })));
    const mine = await get(t.pickerGp, '/warehouse/manifests');
    expect(mine.status).toBe(200);
    for (let i = 0; i < 4; i++) await post(t.marketplace, `/admin/logistics/simulator/shipments/${a.shipments[0].id}/advance`);
    expect((await post(t.dc, '/dc/scan-in', { trackingNumber: a.trackingNumber })).status).toBe(200);
    // Another province's DC cannot see or close this manifest.
    const manifest = await prisma.manifest.findFirstOrThrow({ where: { kind: 'WAREHOUSE_TO_DC', parcels: { some: { vendorOrderId: b.id } } } });
    expect((await get(t.dcKzn, `/dc/manifests/${manifest.id}`)).status).toBe(404);
    expect((await post(t.dcKzn, `/dc/manifests/${manifest.id}/complete`)).status).toBe(404);
    const done = await post(t.dc, `/dc/manifests/${manifest.id}/complete`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.missing).toContain(b.trackingNumber);
    expect(done.body.missing).not.toContain(a.trackingNumber);
    expect((await post(t.dc, `/dc/manifests/${manifest.id}/complete`)).status).toBe(409);
    const open = await get(t.dc, '/dc/discrepancies', { resolved: 'false' });
    const row = open.body.items.find((x: { trackingNumber: string }) => x.trackingNumber === b.trackingNumber);
    expect(row.kind).toBe('MISSING');
    expect((await post(t.dc, `/dc/discrepancies/${row.id}/resolve`, { note: '' })).status).toBe(422);
    expect((await post(t.dcKzn, `/dc/discrepancies/${row.id}/resolve`, { note: 'Found' })).status).toBe(404);
    expect((await post(t.dc, `/dc/discrepancies/${row.id}/resolve`, { note: 'Found on the next truck' })).status).toBe(200);
    // The parcel that was scanned moves on normally.
    expect((await post(t.dc, `/dc/parcels/${a.id}/allocate`, {})).status).toBe(201);
  });
});

describe('access rules of the new routes', () => {
  it('every new non-public route needs a permission and the webhook is the only public one', () => {
    const mine = routeRegistry.filter((r) => /^\/(warehouse|dc|retailpoint|driver|reports\/inventory|webhooks|account\/returns|account\/parcels|vendor\/inbound-shipments|vendor\/warehouses|admin\/logistics|admin\/returns)(\/|$)/.test(r.path));
    expect(mine.length).toBeGreaterThan(60);
    for (const r of mine) {
      if (r.path === '/webhooks/shipday') expect(r.access).toBe('public');
      else expect(typeof r.access, `${r.method} ${r.path}`).toBe('object');
    }
  });

  it('refuses anonymous callers and customers on staff routes', async () => {
    for (const path of ['/warehouse/me', '/warehouse/parcels', '/dc/me', '/retailpoint/me', '/driver/tasks', '/reports/inventory/stock', '/admin/logistics/overview', '/admin/returns']) {
      expect((await api().get(`${P}${path}`)).status, path).toBe(401);
      expect((await get(t.customer, path)).status, path).toBe(403);
    }
  });

  it('keeps Retail Point and DC staff out of warehouse routes and the other way round', async () => {
    expect((await get(t.retail, '/warehouse/parcels')).status).toBe(403);
    expect((await get(t.dc, '/warehouse/stock')).status).toBe(403);
    expect((await get(t.pickerGp, '/dc/parcels')).status).toBe(403);
    expect((await get(t.pickerGp, '/retailpoint/parcels')).status).toBe(403);
  });
});
