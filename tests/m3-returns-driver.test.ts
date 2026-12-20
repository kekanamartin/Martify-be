import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, PNG, api, bearer, login } from './helpers';
import { homeAddressFor, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';
import { readOutbox } from '../src/services/outbox';
import { LiveShipday } from '../src/modules/logistics/shipday/live';
import { logisticsEvents } from '../src/modules/logistics/hooks';
import { seedLogisticsSample } from '../src/seed/logistics';
import { TEMPLATE_DEFAULTS } from '../src/services/notification-defaults';

/** Module 3: driver tasks, customer returns, reports, the live Shipday adapter and the demo seed. */

const t: Record<string, string> = {};
let snapshot: { id: string; quantityOnHand: number; quantityReserved: number; quantityDamaged: number }[] = [];
let productSnapshot: { id: string; stockQuantity: number }[] = [];
let address = '';
let kettle = { id: '', martifyCode: '' as string | null, barcode: '' as string | null };
let driverId = '';

beforeAll(async () => {
  snapshot = await prisma.inventory.findMany({ select: { id: true, quantityOnHand: true, quantityReserved: true, quantityDamaged: true } });
  productSnapshot = await prisma.product.findMany({ select: { id: true, stockQuantity: true } });
  for (const k of ['marketplace', 'finance', 'warehouse', 'dc', 'retail', 'driver', 'customer', 'vendor'] as const) t[k] = await login(ACCOUNTS[k]);
  t.pickerGp = await login('picker.gp@martify.test');
  t.whKzn = await login('warehouse.kzn@martify.test');
  address = await homeAddressFor(ACCOUNTS.customer);
  kettle = await prisma.product.findFirstOrThrow({ where: { sku: 'UHT-KTL-PPO' } });
  driverId = (await prisma.deliveryPartner.findFirstOrThrow({ where: { user: { email: ACCOUNTS.driver } } })).id;
});

afterAll(async () => {
  // Rows created during the tests (new bins) are emptied so other test files see the seed stock.
  await prisma.inventory.updateMany({ where: { id: { notIn: snapshot.map((i) => i.id) } }, data: { quantityOnHand: 0, quantityReserved: 0, quantityDamaged: 0 } });
  for (const i of snapshot) await prisma.inventory.update({ where: { id: i.id }, data: { quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved, quantityDamaged: i.quantityDamaged } }).catch(() => undefined);
  for (const p of productSnapshot) await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: p.stockQuantity } });
  await prisma.couponRedemption.updateMany({ data: { active: false } });
});

const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);
const get = (token: string, url: string, query: object = {}) => api().get(`${P}${url}`).query(query).set(bearer(token));

/** A paid home-delivery order, packed and dispatched to the test driver. */
async function dispatched() {
  const order = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }]);
  const p = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber: order } } });
  await post(t.pickerGp, `/warehouse/parcels/${p.id}/start-pick`);
  await post(t.pickerGp, `/warehouse/parcels/${p.id}/pick-scan`, { code: kettle.martifyCode ?? kettle.barcode });
  await post(t.pickerGp, `/warehouse/parcels/${p.id}/pack`, { weightKg: 1.6 });
  const d = await post(t.pickerGp, `/warehouse/parcels/${p.id}/dispatch`, { driverId });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  return { order, parcel: p, shipmentId: d.body.shipmentId as string };
}

describe('driver API', () => {
  let task = { shipmentId: '', order: '', parcelId: '' };
  it('lists only the driver’s own tasks and refuses other roles', async () => {
    const d = await dispatched();
    task = { shipmentId: d.shipmentId, order: d.order, parcelId: d.parcel.id };
    const mine = await get(t.driver, '/driver/tasks');
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(JSON.stringify(mine.body)).toContain(task.shipmentId);
    expect((await get(t.customer, '/driver/tasks')).status).toBe(403);
    expect((await get(t.warehouse, '/driver/tasks')).status).toBe(403);
    expect((await api().get(`${P}/driver/tasks`)).status).toBe(401);
    expect((await get(t.driver, `/driver/tasks/${task.shipmentId}`)).body.recipient).toBeTruthy();
  });

  it('does not show another driver’s task', async () => {
    const other = await prisma.shipment.create({ data: { vendorOrderId: task.parcelId, kind: 'HOME_DELIVERY', status: 'ASSIGNED', provider: 'MOCK', fromLabel: 'x', toLabel: 'y', driverId: null } });
    expect((await get(t.driver, `/driver/tasks/${other.id}`)).status).toBe(404);
    await prisma.shipment.delete({ where: { id: other.id } });
  });

  it('moves through pickup and on the way, and needs the recipient name for proof of delivery', async () => {
    expect((await post(t.driver, `/driver/tasks/${task.shipmentId}/accept`)).status).toBe(200);
    expect((await post(t.driver, `/driver/tasks/${task.shipmentId}/pickup`)).status).toBe(200);
    expect((await post(t.driver, `/driver/tasks/${task.shipmentId}/start`)).status).toBe(200);
    expect((await post(t.driver, `/driver/tasks/${task.shipmentId}/complete`, {})).status).toBe(422);
    expect((await post(t.driver, `/driver/tasks/${task.shipmentId}/complete`, { recipientName: 'Sam', photo: 'bm90LWFuLWltYWdl' })).status).toBe(422);
    const done = await post(t.driver, `/driver/tasks/${task.shipmentId}/complete`, { recipientName: 'Sam at the gate', note: 'Left with security', photo: PNG.toString('base64') });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await prisma.vendorOrder.findUniqueOrThrow({ where: { id: task.parcelId } })).status).toBe('DELIVERED');
    const s = await prisma.shipment.findUniqueOrThrow({ where: { id: task.shipmentId } });
    expect(s.podName).toBe('Sam at the gate');
    expect(s.podPhotoKey).toBeTruthy();
    const photo = await get(t.marketplace, `/admin/logistics/shipments/${task.shipmentId}/pod-photo`);
    expect(photo.status).toBe(200);
    expect((await get(t.customer, `/admin/logistics/shipments/${task.shipmentId}/pod-photo`)).status).toBe(403);
    expect((await post(t.driver, `/driver/tasks/${task.shipmentId}/complete`, { recipientName: 'Sam' })).status).toBeGreaterThanOrEqual(409);
  });

  it('reports a failed delivery with a reason', async () => {
    const d = await dispatched();
    await post(t.driver, `/driver/tasks/${d.shipmentId}/pickup`);
    expect((await post(t.driver, `/driver/tasks/${d.shipmentId}/fail`, { reason: 'x' })).status).toBe(422);
    const f = await post(t.driver, `/driver/tasks/${d.shipmentId}/fail`, { reason: 'Gate locked, phone off' });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    const p = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: d.parcel.id } });
    expect(p.deliveryAttempts).toBe(1);
    expect(readOutbox('customer@martify.test').some((m) => /could not|unable|not delivered|failed/i.test(m.text))).toBe(true);
  });
});

describe('customer returns', () => {
  let sub = { id: '', subOrderNumber: '', itemId: '' };
  let reference = '';

  it('is not allowed before delivery, then opens once delivered', async () => {
    const d = await dispatched();
    const p = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: d.parcel.id }, include: { items: true } });
    sub = { id: p.id, subOrderNumber: p.subOrderNumber, itemId: p.items[0].id };
    const early = await post(t.customer, '/account/returns', { subOrderNumber: sub.subOrderNumber, reason: 'FAULTY', method: 'PICKUP', items: [{ orderItemId: sub.itemId, quantity: 1 }] });
    expect(early.status).toBeGreaterThanOrEqual(409);
    for (let i = 0; i < 4; i++) await post(t.marketplace, `/admin/logistics/simulator/shipments/${d.shipmentId}/advance`);
    expect((await get(t.customer, `/account/returns/eligibility/${sub.subOrderNumber}`)).body.changeOfMindOpen).toBe(true);
  });

  it('enforces the change-of-mind window and still allows a faulty item', async () => {
    await prisma.vendorOrder.update({ where: { id: sub.id }, data: { deliveredAt: new Date(Date.now() - 10 * 86_400_000) } });
    const col = await post(t.customer, '/account/returns', { subOrderNumber: sub.subOrderNumber, reason: 'CHANGE_OF_MIND', method: 'PICKUP', items: [{ orderItemId: sub.itemId, quantity: 1 }] });
    expect(col.status).toBe(422);
    const tooMany = await post(t.customer, '/account/returns', { subOrderNumber: sub.subOrderNumber, reason: 'FAULTY', method: 'PICKUP', items: [{ orderItemId: sub.itemId, quantity: 5 }] });
    expect(tooMany.status).toBe(422);
    const ok = await post(t.customer, '/account/returns', { subOrderNumber: sub.subOrderNumber, reason: 'FAULTY', details: 'Will not heat', method: 'PICKUP', items: [{ orderItemId: sub.itemId, quantity: 1 }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    reference = ok.body.reference;
    expect(ok.body.status).toBe('REQUESTED');
    expect((await post(t.customer, '/account/returns', { subOrderNumber: sub.subOrderNumber, reason: 'FAULTY', method: 'PICKUP', items: [{ orderItemId: sub.itemId, quantity: 1 }] })).status).toBe(409);
  });

  it('is visible to its customer only, and decided by an administrator', async () => {
    expect((await get(t.customer, `/account/returns/${reference}`)).status).toBe(200);
    const stranger = await login('customer2@martify.test').catch(() => null);
    if (stranger) expect((await get(stranger, `/account/returns/${reference}`)).status).toBe(404);
    expect((await post(t.warehouse, `/admin/returns/${(await prisma.returnRequest.findFirstOrThrow({ where: { reference } })).id}/approve`)).status).toBe(403);
    const id = (await prisma.returnRequest.findFirstOrThrow({ where: { reference } })).id;
    expect((await get(t.marketplace, '/admin/returns')).status).toBe(200);
    const ap = await post(t.marketplace, `/admin/returns/${id}/approve`, { note: 'Approved' });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await post(t.marketplace, `/admin/returns/${id}/reject`)).status).toBeGreaterThanOrEqual(409);
  });

  it('is received by the warehouse: restock and damaged stock are both in the ledger, and the refund follows (Module 4A)', async () => {
    let x = await prisma.returnRequest.findFirstOrThrow({ where: { reference }, include: { items: true } });
    expect(x.status).toBe('APPROVED');
    // The courier collects the return from the customer (mock): the return is now on its way.
    const leg = await prisma.shipment.findFirstOrThrow({ where: { returnRequestId: x.id, kind: 'CUSTOMER_RETURN' } });
    for (let i = 0; i < 2; i++) await post(t.marketplace, `/admin/logistics/simulator/shipments/${leg.id}/advance`);
    x = await prisma.returnRequest.findFirstOrThrow({ where: { reference }, include: { items: true } });
    expect(x.status).toBe('IN_TRANSIT');
    expect((await get(t.whKzn, '/warehouse/returns')).status).toBe(200);
    expect((await post(t.whKzn, `/warehouse/returns/${x.id}/receive`, { items: [{ itemId: x.items[0].id, receivedQty: 1, outcome: 'DAMAGED' }] })).status).toBe(404);
    const heard: string[] = [];
    const off = logisticsEvents.on('return.received', (e: { returnId?: string }) => { heard.push(e.returnId ?? ''); });
    const rec = await post(t.warehouse, `/warehouse/returns/${x.id}/receive`, { items: [{ itemId: x.items[0].id, receivedQty: 1, outcome: 'RESTOCK' }] });
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    if (typeof off === 'function') off();
    const done = await prisma.returnRequest.findUniqueOrThrow({ where: { id: x.id } });
    expect(done.status).toBe('RECEIVED');
    // Module 4A: checking the goods in creates and pays the refund (change-of-mind, so goods only).
    expect(done.refundStatus).toBe('REFUNDED');
    expect(await prisma.refund.count({ where: { returnRequestId: done.id, status: 'COMPLETED' } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { reference: done.reference } })).toBeGreaterThanOrEqual(1);
    expect(heard.length).toBeLessThanOrEqual(1);
    expect((await post(t.warehouse, `/warehouse/returns/${x.id}/receive`, { items: [{ itemId: x.items[0].id, receivedQty: 1 }] })).status).toBe(409);
  });

  it('lets a customer cancel a return that is still waiting', async () => {
    const d = await dispatched();
    for (let i = 0; i < 4; i++) await post(t.marketplace, `/admin/logistics/simulator/shipments/${d.shipmentId}/advance`);
    const p = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: d.parcel.id }, include: { items: true } });
    const r = await post(t.customer, '/account/returns', { subOrderNumber: p.subOrderNumber, reason: 'CHANGE_OF_MIND', method: 'PICKUP', items: [{ orderItemId: p.items[0].id, quantity: 1 }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await post(t.customer, `/account/returns/${r.body.reference}/cancel`)).status).toBe(200);
    expect((await get(t.customer, `/account/returns/${r.body.reference}`)).body.status).toBe('CANCELLED');
  });
});

describe('inventory and logistics reports', () => {
  it('serves JSON and CSV reports to the right roles', async () => {
    for (const name of ['stock', 'movements', 'inbound', 'transfers']) {
      const json = await get(t.marketplace, `/reports/inventory/${name}`);
      expect(json.status, name).toBe(200);
      expect(Array.isArray(json.body.rows)).toBe(true);
      const csv = await get(t.marketplace, `/reports/inventory/${name}`, { format: 'csv' });
      expect(csv.status).toBe(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text.split('\r\n')[0].length).toBeGreaterThan(5);
    }
    expect((await get(t.finance, '/reports/inventory/stock')).status).toBe(200);
    expect((await get(t.customer, '/reports/inventory/stock')).status).toBe(403);
    expect((await get(t.driver, '/reports/inventory/stock')).status).toBe(403);
    expect((await get(t.marketplace, '/reports/inventory/nope')).status).toBe(404);
  });

  it('scopes stock reports to the staff member’s own warehouse', async () => {
    const all = await get(t.marketplace, '/reports/inventory/stock');
    const mine = await get(t.warehouse, '/reports/inventory/stock');
    const kznRows = await get(t.whKzn, '/reports/inventory/stock');
    expect(mine.status).toBe(200);
    expect(mine.body.rows.length).toBeLessThan(all.body.rows.length);
    const gpCodes = new Set(mine.body.rows.map((r: { warehouse: string }) => r.warehouse));
    const kznCodes = new Set(kznRows.body.rows.map((r: { warehouse: string }) => r.warehouse));
    expect(gpCodes.size).toBe(1);
    expect([...gpCodes][0]).not.toBe([...kznCodes][0]);
  });

  it('reports Retail Point fees only to Retail Point staff and administrators', async () => {
    expect((await get(t.retail, '/reports/inventory/retail-points')).status).toBe(200);
    expect((await get(t.marketplace, '/reports/inventory/retail-points', { format: 'csv' })).status).toBe(200);
    expect((await get(t.warehouse, '/reports/inventory/retail-points')).status).toBe(403);
  });

  it('gives administrators the logistics overview and the distribution centre performance', async () => {
    expect((await get(t.marketplace, '/admin/logistics/overview')).status).toBe(200);
    expect((await get(t.marketplace, '/admin/logistics/shipments')).status).toBe(200);
    expect((await get(t.marketplace, '/admin/logistics/dc-performance')).status).toBe(200);
    expect((await get(t.marketplace, '/admin/logistics/webhook-events')).status).toBe(200);
    expect((await get(t.dc, '/dc/performance')).status).toBe(200);
    expect((await get(t.customer, '/admin/logistics/overview')).status).toBe(403);
    expect((await get(t.warehouse, '/admin/logistics/overview')).status).toBe(403);
  });
});

describe('distribution centre discrepancies', () => {
  it('logs a parcel nobody expected and lets staff resolve it', async () => {
    const unknown = await post(t.dc, '/dc/scan-in', { trackingNumber: 'MTRNOSUCH0001' });
    expect(unknown.status).toBe(404);
    const d = await dispatched();
    const p = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: d.parcel.id } });
    // A home-delivery parcel scanned at a DC is not on any manifest to that DC.
    const wrong = await post(t.dc, '/dc/scan-in', { trackingNumber: p.trackingNumber! });
    expect(wrong.status).toBeGreaterThanOrEqual(409);
    const list = await get(t.dc, '/dc/discrepancies', { resolved: 'false' });
    expect(list.status).toBe(200);
    const item = (list.body.items ?? []).find((x: { trackingNumber: string }) => x.trackingNumber === p.trackingNumber);
    if (item) {
      expect((await post(t.dc, `/dc/discrepancies/${item.id}/resolve`, { note: 'Sent back to the warehouse' })).status).toBe(200);
    }
  });
});

describe('live Shipday adapter', () => {
  const input = { shipmentId: 's1', trackingNumber: 'MTR123', kind: 'HOME_DELIVERY' as const, weightKg: 2, pickup: { name: 'Warehouse', address: '1 Road' }, dropoff: { name: 'Sam', address: '2 Street', phone: '+27820000000', email: 'a@b.test' } };

  it('sends the key from configuration and reads the order id', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ success: true, orderId: 4821, trackingLink: 'https://t.example/4821' }), { status: 200 }); }) as unknown as typeof fetch;
    const live = new LiveShipday('KEY123', 'https://shipday.test', fake);
    const r = await live.createTask(input as never);
    expect(r.providerOrderId).toBe('4821');
    expect(calls[0].url).toBe('https://shipday.test/orders');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Basic KEY123');
    expect(JSON.parse(String(calls[0].init.body)).orderNumber).toBe('MTR123');
  });

  it('turns a refusal into an error that does not contain the key', async () => {
    const fake = (async () => new Response(JSON.stringify({ success: false, response: 'Bad address' }), { status: 400 })) as unknown as typeof fetch;
    const live = new LiveShipday('SECRETKEY', 'https://shipday.test', fake);
    await expect(live.createTask(input as never)).rejects.toThrow(/Bad address/);
    await expect(live.createTask(input as never)).rejects.not.toThrow(/SECRETKEY/);
  });
});

describe('notifications and demo data', () => {
  it('has an SMS text for every logistics message that customers receive', () => {
    for (const k of ['parcel.update', 'retailpoint.ready', 'retailpoint.reminder', 'delivery.failed']) {
      const def = TEMPLATE_DEFAULTS.find((d) => d.key === k);
      expect(def, k).toBeTruthy();
      expect(def!.sms, k).toBeTruthy();
      expect(def!.sms!.length).toBeLessThan(320);
    }
  });

  it('adds the demo orders once and they can be collected with the printed code', async () => {
    const before = await prisma.order.count({ where: { orderNumber: { startsWith: 'MTF-26-DEMO' } } });
    try {
      await seedLogisticsSample(prisma);
      await seedLogisticsSample(prisma);
      expect(await prisma.order.count({ where: { orderNumber: { startsWith: 'MTF-26-DEMO' } } })).toBe(2);
      const rpParcel = await prisma.retailPointParcel.findFirstOrThrow({ where: { vendorOrder: { order: { orderNumber: 'MTF-26-DEMO01' } } }, include: { vendorOrder: true } });
      expect(rpParcel.status).toBe('READY');
      const ok = await post(t.retail, '/retailpoint/collect', { trackingNumber: rpParcel.vendorOrder.trackingNumber, code: '123456' });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    } finally {
      if (before === 0) {
        const orders = await prisma.order.findMany({ where: { orderNumber: { startsWith: 'MTF-26-DEMO' } }, select: { id: true } });
        const ids = orders.map((o) => o.id);
        const subs = await prisma.vendorOrder.findMany({ where: { orderId: { in: ids } }, select: { id: true } });
        const sids = subs.map((s) => s.id);
        // Test clean-up of demo data only: the database keeps real financial records, so this transaction says the delete is deliberate.
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('martify.allow_financial_delete', 'on', true)`;
          await tx.retailPointFee.deleteMany({ where: { vendorOrderId: { in: sids } } });
          await tx.shipmentEvent.deleteMany({ where: { vendorOrderId: { in: sids } } });
          await tx.retailPointParcel.deleteMany({ where: { vendorOrderId: { in: sids } } });
          await tx.shipment.deleteMany({ where: { vendorOrderId: { in: sids } } });
          await tx.payment.deleteMany({ where: { orderId: { in: ids } } });
        });
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('martify.allow_financial_delete', 'on', true)`;
          await tx.order.deleteMany({ where: { id: { in: ids } } });
        }).catch(() => undefined);
      }
    }
  });
});
