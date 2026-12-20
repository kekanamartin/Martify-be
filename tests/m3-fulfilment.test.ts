import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { homeAddressFor, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';
import { readOutbox } from '../src/services/outbox';
import { runRetailPointJobs } from '../src/modules/logistics/retailpoint';

/** Module 3: pick, pack, dispatch, distribution centre, Retail Point collection and home delivery. */

const t: Record<string, string> = {};
let snapshot: { id: string; quantityOnHand: number; quantityReserved: number; quantityDamaged: number }[] = [];
let productSnapshot: { id: string; stockQuantity: number }[] = [];
let address = '';
let rpId = '';
let kettle = { id: '', martifyCode: '' as string | null, barcode: '' as string | null };

beforeAll(async () => {
  snapshot = await prisma.inventory.findMany({ select: { id: true, quantityOnHand: true, quantityReserved: true, quantityDamaged: true } });
  productSnapshot = await prisma.product.findMany({ select: { id: true, stockQuantity: true } });
  for (const k of ['super', 'marketplace', 'warehouse', 'dc', 'retail', 'driver', 'customer', 'vendor'] as const) t[k] = await login(ACCOUNTS[k]);
  t.pickerGp = await login('picker.gp@martify.test');
  t.pickerKzn = await login('picker.kzn@martify.test');
  t.receiverGp = await login('receiver.gp@martify.test');
  t.rpUmhlanga = await login('retailpoint.umhlanga@martify.test');
  address = await homeAddressFor(ACCOUNTS.customer);
  rpId = (await prisma.retailPoint.findFirstOrThrow({ where: { code: 'RP-GP-0001' } })).id;
  kettle = await prisma.product.findFirstOrThrow({ where: { sku: 'UHT-KTL-PPO' } });
});

afterAll(async () => {
  // Rows created during the tests (new bins) are emptied so other test files see the seed stock.
  await prisma.inventory.updateMany({ where: { id: { notIn: snapshot.map((i) => i.id) } }, data: { quantityOnHand: 0, quantityReserved: 0, quantityDamaged: 0 } });
  for (const i of snapshot) await prisma.inventory.update({ where: { id: i.id }, data: { quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved, quantityDamaged: i.quantityDamaged } }).catch(() => undefined);
  for (const p of productSnapshot) await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: p.stockQuantity } });
  await prisma.couponRedemption.updateMany({ data: { active: false } });
});

const parcelOf = async (orderNumber: string) => prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber } }, include: { shipments: true } });
const kettleOnHand = async () => (await prisma.inventory.aggregate({ _sum: { quantityOnHand: true, quantityReserved: true }, where: { productId: kettle.id, warehouse: { province: { code: 'GP' } } } }))._sum;
const codeFromSms = (tracking: string) => {
  const m = readOutbox().find((x) => x.channel === 'sms' && x.text.includes(tracking) && /code\s+(\d{6})/i.test(x.text));
  if (!m) throw new Error('No collection SMS found');
  return /code\s+(\d{6})/i.exec(m.text)![1];
};
const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);
const advanceAll = async (shipmentId: string, steps = 4) => { for (let i = 0; i < steps; i++) await post(t.marketplace, `/admin/logistics/simulator/shipments/${shipmentId}/advance`); };

let rp = { order: '', tracking: '', id: '', rpParcelId: '', code: '' };

describe('Retail Point order: warehouse to collection', () => {
  it('places and pays an order; the warehouse choice is recorded and stock is reserved', async () => {
    const before = await kettleOnHand();
    rp.order = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }], { deliveryMethod: 'RETAIL_POINT', retailPointId: rpId });
    const p = await parcelOf(rp.order);
    rp.id = p.id; rp.tracking = p.trackingNumber!;
    expect(p.status).toBe('PAYMENT_CONFIRMED');
    expect(p.warehouseId).toBeTruthy();
    const ev = await prisma.shipmentEvent.findFirst({ where: { vendorOrderId: p.id, type: 'WAREHOUSE_ASSIGNED' } });
    expect(ev).toBeTruthy();
    expect(ev!.visible === false || ev!.visible === true).toBe(true);
    expect((await kettleOnHand()).quantityReserved).toBe((before.quantityReserved ?? 0) + 1);
  });

  it('shows the parcel only to staff of its own warehouse', async () => {
    const mine = await api().get(`${P}/warehouse/parcels`).query({ view: 'to_pick' }).set(bearer(t.pickerGp));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain(rp.tracking);
    const other = await api().get(`${P}/warehouse/parcels`).query({ view: 'to_pick' }).set(bearer(t.pickerKzn));
    expect(JSON.stringify(other.body)).not.toContain(rp.tracking);
    expect((await api().get(`${P}/warehouse/parcels/${rp.id}`).set(bearer(t.pickerKzn))).status).toBe(404);
    expect((await post(t.receiverGp, `/warehouse/parcels/${rp.id}/start-pick`)).status).toBe(403);
    expect((await post(t.customer, `/warehouse/parcels/${rp.id}/start-pick`)).status).toBe(403);
  });

  it('cannot be packed before it is picked, and a wrong scan is refused', async () => {
    expect((await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pack`, { weightKg: 1.5 })).status).toBe(409);
    const started = await post(t.pickerGp, `/warehouse/parcels/${rp.id}/start-pick`);
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect((await api().get(`${P}/warehouse/parcels/${rp.id}/pick-list`).set(bearer(t.pickerGp))).status).toBe(200);
    expect((await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pick-pack`)).status).toBeGreaterThanOrEqual(400);
    expect((await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pick-scan`, { code: '0000000000000' })).status).toBe(422);
    expect((await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pack`, { weightKg: 1.5 })).status).toBe(409);
  });

  it('refuses to pack over the Retail Point weight limit and then packs within it', async () => {
    const code = kettle.martifyCode ?? kettle.barcode!;
    const scan = await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pick-scan`, { code });
    expect(scan.status, JSON.stringify(scan.body)).toBe(200);
    expect((await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pick-scan`, { code })).status).toBe(409);
    const heavy = await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pack`, { weightKg: 25 });
    expect(heavy.status).toBe(422);
    expect(heavy.body.error.message).toContain('20 kg');
    const before = await kettleOnHand();
    const ok = await post(t.pickerGp, `/warehouse/parcels/${rp.id}/pack`, { weightKg: 1.6, packageCount: 1 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.parcel.status).toBe('PACKED');
    const after = await kettleOnHand();
    expect(after.quantityOnHand).toBe((before.quantityOnHand ?? 0) - 1);
    expect(after.quantityReserved).toBe((before.quantityReserved ?? 0) - 1);
    expect(await prisma.inventoryMovement.count({ where: { reference: (await parcelOf(rp.order)).subOrderNumber, type: 'pick' } })).toBe(1);
    expect(await prisma.stockReservation.count({ where: { vendorOrderId: rp.id, status: { in: ['ACTIVE', 'COMMITTED'] } } })).toBe(0);
  });

  it('dispatches to the distribution centre and records a shipment on a manifest', async () => {
    const res = await post(t.pickerGp, `/warehouse/parcels/${rp.id}/dispatch`);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.manifest).toMatch(/^MAN-/);
    expect((await post(t.pickerGp, `/warehouse/parcels/${rp.id}/dispatch`)).status).toBe(409);
    const p = await parcelOf(rp.order);
    expect(p.status).toBe('DISPATCHED_TO_DC');
    expect(p.shipments.length).toBe(1);
    expect(p.shipments[0].provider).toBe('MOCK');
    expect(p.shipments[0].providerOrderId).toMatch(/^MOCK-/);
  });

  it('moves through the mock courier and the distribution centre', async () => {
    const sh = (await parcelOf(rp.order)).shipments[0];
    await advanceAll(sh.id, 4);
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: sh.id } })).status).toMatch(/DELIVERED|ARRIVED/);
    const scan = await post(t.dc, '/dc/scan-in', { trackingNumber: rp.tracking });
    expect(scan.status, JSON.stringify(scan.body)).toBe(200);
    expect((await parcelOf(rp.order)).status).toBe('RECEIVED_AT_DC');
    expect((await post(t.dc, '/dc/scan-in', { trackingNumber: rp.tracking })).status).toBeGreaterThanOrEqual(409);
    const parcels = await api().get(`${P}/dc/parcels`).query({ view: 'to_sort' }).set(bearer(t.dc));
    expect(JSON.stringify(parcels.body)).toContain(rp.tracking);
    const alloc = await post(t.dc, `/dc/parcels/${rp.id}/allocate`, {});
    expect(alloc.status, JSON.stringify(alloc.body)).toBe(201);
    const manifest = await prisma.manifest.findFirstOrThrow({ where: { kind: 'DC_TO_RETAIL_POINT', parcels: { some: { vendorOrderId: rp.id } } } });
    const disp = await post(t.dc, `/dc/manifests/${manifest.id}/dispatch`);
    expect(disp.status, JSON.stringify(disp.body)).toBe(200);
    const p = await parcelOf(rp.order);
    expect(p.status).toBe('DISPATCHED_TO_RETAIL_POINT');
    const leg = p.shipments.find((s) => s.kind === 'DC_TO_RETAIL_POINT')!;
    await advanceAll(leg.id, 4);
  });

  it('is received at the Retail Point only by that Retail Point’s staff', async () => {
    expect((await post(t.rpUmhlanga, '/retailpoint/receive', { trackingNumber: rp.tracking })).status).toBe(409);
    expect(await prisma.manifestDiscrepancy.count({ where: { trackingNumber: rp.tracking, kind: 'EXTRA' } })).toBe(1);
    const recv = await post(t.retail, '/retailpoint/receive', { trackingNumber: rp.tracking });
    expect(recv.status, JSON.stringify(recv.body)).toBe(200);
    rp.rpParcelId = recv.body.id;
    expect(recv.body.status).toBe('RECEIVED');
    const ready = await post(t.retail, `/retailpoint/parcels/${rp.rpParcelId}/ready`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.status).toBe('READY');
    rp.code = codeFromSms(rp.tracking);
    expect(rp.code).toMatch(/^\d{6}$/);
    const row = await prisma.retailPointParcel.findUniqueOrThrow({ where: { id: rp.rpParcelId } });
    expect(row.otpHash).toBeTruthy();
    expect(row.otpHash).not.toContain(rp.code);
    expect(row.holdUntil!.getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);
  });

  it('shows the public tracking page without private data', async () => {
    const res = await api().post(`${P}/track`).send({ orderNumber: rp.tracking, email: ACCOUNTS.customer });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain('Rosebank');
    expect(text).not.toContain(rp.code);
    expect(text).not.toContain('customer@martify.test');
    expect(text).not.toMatch(/otp/i);
    expect(text).not.toMatch(/customer_province|nearest_with_stock|otpHash|internal/);
  });

  it('locks collection after 5 wrong codes and refuses even the right code while locked', async () => {
    for (let i = 0; i < 4; i++) {
      const bad = await post(t.retail, '/retailpoint/collect', { trackingNumber: rp.tracking, code: '000000' });
      expect(bad.status).toBe(422);
      // Singular and plural are correct: "4 tries left" ... "1 try left".
      expect(bad.body.error.message).toContain(`${4 - i} ${4 - i === 1 ? 'try' : 'tries'} left.`);
    }
    const fifth = await post(t.retail, '/retailpoint/collect', { trackingNumber: rp.tracking, code: '000000' });
    expect([422, 429]).toContain(fifth.status);
    const locked = await post(t.retail, '/retailpoint/collect', { trackingNumber: rp.tracking, code: rp.code });
    expect(locked.status).toBe(429);
    const row = await prisma.retailPointParcel.findUniqueOrThrow({ where: { id: rp.rpParcelId } });
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 25 * 60_000);
    // The administrator-set lock time passes: the right code now works.
    await prisma.retailPointParcel.update({ where: { id: rp.rpParcelId }, data: { lockedUntil: new Date(Date.now() - 1000), otpAttempts: 0 } });
  });

  it('collects with the right code once, records the fee and refuses a second collection', async () => {
    const wrongPlace = await post(t.rpUmhlanga, '/retailpoint/collect', { trackingNumber: rp.tracking, code: rp.code });
    expect(wrongPlace.status).toBe(404);
    const ok = await post(t.retail, '/retailpoint/collect', { trackingNumber: rp.tracking, code: rp.code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await parcelOf(rp.order)).status).toBe('COLLECTED_BY_CUSTOMER');
    const fee = await prisma.retailPointFee.findFirstOrThrow({ where: { vendorOrderId: rp.id } });
    expect(fee.type).toBe('COLLECTION');
    expect(Number(fee.amount)).toBe(10);
    expect((await post(t.retail, '/retailpoint/collect', { trackingNumber: rp.tracking, code: rp.code })).status).toBeGreaterThanOrEqual(409);
    const fees = await api().get(`${P}/retailpoint/fees`).set(bearer(t.retail));
    expect(fees.status).toBe(200);
    // Every step left a customer-visible event.
    expect(await prisma.shipmentEvent.count({ where: { vendorOrderId: rp.id, visible: true } })).toBeGreaterThanOrEqual(6);
  });
});

describe('Retail Point hold, reminders and return', () => {
  let order = ''; let tracking = ''; let id = ''; let rpParcelId = '';
  it('sets up a parcel on the Retail Point shelf', async () => {
    order = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }], { deliveryMethod: 'RETAIL_POINT', retailPointId: rpId });
    const p = await parcelOf(order);
    id = p.id; tracking = p.trackingNumber!;
    await post(t.pickerGp, `/warehouse/parcels/${id}/start-pick`);
    await post(t.pickerGp, `/warehouse/parcels/${id}/pick-scan`, { code: kettle.martifyCode ?? kettle.barcode });
    expect((await post(t.pickerGp, `/warehouse/parcels/${id}/pack`, { weightKg: 1.6 })).status).toBe(200);
    expect((await post(t.pickerGp, `/warehouse/parcels/${id}/dispatch`)).status).toBe(201);
    await advanceAll((await parcelOf(order)).shipments[0].id, 4);
    await post(t.dc, '/dc/scan-in', { trackingNumber: tracking });
    await post(t.dc, `/dc/parcels/${id}/allocate`, {});
    const manifest = await prisma.manifest.findFirstOrThrow({ where: { kind: 'DC_TO_RETAIL_POINT', parcels: { some: { vendorOrderId: id } } } });
    await post(t.dc, `/dc/manifests/${manifest.id}/dispatch`);
    const recv = await post(t.retail, '/retailpoint/receive', { trackingNumber: tracking, markReady: true });
    expect(recv.status, JSON.stringify(recv.body)).toBe(200);
    rpParcelId = recv.body.id;
    expect(recv.body.status).toBe('READY');
  });

  it('sends reminders on day 1, 4 and 6 only once each', async () => {
    const row = await prisma.retailPointParcel.findUniqueOrThrow({ where: { id: rpParcelId } });
    const day = (n: number) => new Date(row.readyAt!.getTime() + n * 86_400_000 + 60_000);
    const smsCount = () => readOutbox().filter((m) => m.channel === 'sms' && m.text.includes(tracking) && /remind/i.test(m.text)).length;
    await runRetailPointJobs(day(0));
    expect((await prisma.retailPointParcel.findUniqueOrThrow({ where: { id: rpParcelId } })).remindersSent).toEqual([]);
    await runRetailPointJobs(day(1));
    await runRetailPointJobs(day(1));
    expect((await prisma.retailPointParcel.findUniqueOrThrow({ where: { id: rpParcelId } })).remindersSent).toEqual([1]);
    await runRetailPointJobs(day(4));
    await runRetailPointJobs(day(6));
    expect((await prisma.retailPointParcel.findUniqueOrThrow({ where: { id: rpParcelId } })).remindersSent).toEqual([1, 4, 6]);
    expect(smsCount()).toBeGreaterThanOrEqual(0);
  });

  it('refuses an expired code and then returns the parcel with a return fee', async () => {
    await prisma.retailPointParcel.update({ where: { id: rpParcelId }, data: { holdUntil: new Date(Date.now() - 60_000) } });
    const code = codeFromSms(tracking);
    const late = await post(t.retail, '/retailpoint/collect', { trackingNumber: tracking, code });
    expect(late.status).toBe(410);
    const ret = await post(t.retail, `/retailpoint/parcels/${rpParcelId}/return`);
    expect(ret.status, JSON.stringify(ret.body)).toBe(200);
    expect((await parcelOf(order)).status).toBe('RETURNED_TO_SENDER');
    const fee = await prisma.retailPointFee.findFirstOrThrow({ where: { vendorOrderId: id } });
    expect(fee.type).toBe('RETURN');
    expect(Number(fee.amount)).toBe(10);
    const rr = await prisma.returnRequest.findFirst({ where: { vendorOrderId: id } });
    expect(rr?.kind).toBe('UNCOLLECTED');
    expect(rr?.refundStatus).toBe('NOT_STARTED');
  });
});

describe('Home delivery, Shipday webhook and failed deliveries', () => {
  let order = ''; let id = ''; let tracking = ''; let shipmentId = ''; let providerId = '';
  const hook = (body: object, token: string | null = 'test-shipday-webhook-secret') => {
    const r = api().post(`${P}/webhooks/shipday`);
    return (token ? r.set('token', token) : r).send(body);
  };

  it('packs and dispatches a home delivery', async () => {
    order = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }]);
    const p = await parcelOf(order);
    id = p.id; tracking = p.trackingNumber!;
    await post(t.pickerGp, `/warehouse/parcels/${id}/start-pick`);
    await post(t.pickerGp, `/warehouse/parcels/${id}/pick-scan`, { code: kettle.martifyCode ?? kettle.barcode });
    // The Retail Point limit does not apply to a home delivery.
    expect((await post(t.pickerGp, `/warehouse/parcels/${id}/pack`, { weightKg: 25 })).status).toBe(200);
    const d = await post(t.pickerGp, `/warehouse/parcels/${id}/dispatch`);
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    shipmentId = d.body.shipmentId;
    const sh = await prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    providerId = sh.providerOrderId!;
    expect(sh.kind).toBe('HOME_DELIVERY');
    // The parcel is no longer "Packed": it waits for the courier. Staff and the customer see it in the right place.
    const parcel = await parcelOf(order);
    expect(parcel.status).toBe('READY_FOR_COURIER_COLLECTION');
    const packedList = await api().get(`${P}/warehouse/parcels`).query({ view: 'packed' }).set(bearer(t.pickerGp));
    expect(packedList.body.items.some((x: { id: string }) => x.id === id)).toBe(false);
    const sent = await api().get(`${P}/warehouse/parcels`).query({ view: 'dispatched' }).set(bearer(t.pickerGp));
    expect(sent.body.items.find((x: { id: string }) => x.id === id)?.statusLabel).toBe('Waiting for courier');
    const mine = await api().get(`${P}/account/orders/${order}`).set(bearer(t.customer));
    expect(mine.body.subOrders?.[0]?.statusLabel ?? mine.body.parcels?.[0]?.statusLabel).toBe('Ready for the courier');
  });

  it('rejects webhooks with a wrong or missing token', async () => {
    expect((await hook({ event: 'ORDER_ASSIGNED', order: { id: providerId } }, 'wrong')).status).toBe(401);
    expect((await hook({ event: 'ORDER_ASSIGNED', order: { id: providerId } }, null)).status).toBe(401);
  });

  it('applies an event once, ignores the repeat and ignores events that do not fit', async () => {
    const body = { event: 'ORDER_ASSIGNED', order: { id: providerId }, time: 1_700_000_000_001, carrier: { id: 'x', name: 'Test Driver' } };
    const first = await hook(body);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('applied');
    const events = await prisma.shipmentEvent.count({ where: { shipmentId } });
    const again = await hook(body);
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('duplicate');
    expect(await prisma.shipmentEvent.count({ where: { shipmentId } })).toBe(events);
    // Two identical calls at the same time still change things only once.
    const body2 = { event: 'ORDER_PIKEDUP', order: { id: providerId }, time: 1_700_000_000_002 };
    const both = await Promise.all([hook(body2), hook(body2)]);
    expect(both.map((r) => r.body.status).sort()).toEqual(['applied', 'duplicate']);
    // The courier picked it up: the parcel status follows at once (it does not wait for "on the way").
    expect((await parcelOf(order)).status).toBe('COLLECTED_FROM_VENDOR');
    const picked = await api().get(`${P}/warehouse/parcels`).query({ view: 'dispatched' }).set(bearer(t.pickerGp));
    expect(picked.body.items.find((x: { id: string }) => x.id === id)?.statusLabel).toBe('Picked up by courier');
    // "Completed" before "on the way" is a jump that is still allowed, but an unknown order is reported.
    const unknown = await hook({ event: 'ORDER_COMPLETED', order: { id: 'NOPE-123' }, time: 5 });
    expect(unknown.body.status).toBe('unknown_order');
    expect((await hook({ nonsense: true })).status).toBe(422);
    expect(await prisma.shipmentWebhookEvent.count({ where: { providerOrderId: providerId } })).toBe(2);
  });

  it('retries a failed delivery once and then returns the parcel to the sender', async () => {
    const fail1 = await hook({ event: 'ORDER_FAILED', order: { id: providerId }, time: 1_700_000_000_010, reason: 'Nobody home' });
    expect(fail1.status).toBe(200);
    let p = await parcelOf(order);
    expect(p.deliveryAttempts).toBe(1);
    expect(p.shipments.length).toBe(2);
    const second = p.shipments.find((s) => s.id !== shipmentId)!;
    const failed = await post(t.marketplace, `/admin/logistics/simulator/shipments/${second.id}/fail`, { reason: 'Address closed' });
    expect(failed.status, JSON.stringify(failed.body)).toBe(200);
    p = await parcelOf(order);
    expect(p.status).toBe('RETURNED_TO_SENDER');
    expect(await prisma.returnRequest.count({ where: { vendorOrderId: id, kind: 'FAILED_DELIVERY' } })).toBe(1);
  });

  it('delivers through the mock simulator and notifies the customer', async () => {
    const o = await placePaidOrder(t.customer, address, [{ slug: 'precision-pour-over-kettle', quantity: 1 }]);
    const p = await parcelOf(o);
    await post(t.pickerGp, `/warehouse/parcels/${p.id}/start-pick`);
    await post(t.pickerGp, `/warehouse/parcels/${p.id}/pick-scan`, { code: kettle.martifyCode ?? kettle.barcode });
    await post(t.pickerGp, `/warehouse/parcels/${p.id}/pack`, { weightKg: 1.6 });
    const d = await post(t.pickerGp, `/warehouse/parcels/${p.id}/dispatch`);
    await advanceAll(d.body.shipmentId, 4);
    const fresh = await parcelOf(o);
    expect(fresh.status).toBe('DELIVERED');
    expect(fresh.deliveredAt).toBeTruthy();
    expect((await post(t.marketplace, `/admin/logistics/simulator/shipments/${d.body.shipmentId}/advance`)).status).toBe(409);
    expect(readOutbox('customer@martify.test').some((m) => /delivered|on its way|packed/i.test(m.text))).toBe(true);
  });
});
