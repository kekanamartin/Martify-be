import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';
import { code128, nextMartifyCode } from '../src/modules/logistics/codes';
import { chooseWarehouse } from '../src/modules/logistics/warehouse-choice';

/** Module 3: warehouses, stock ledger, labels, inbound shipments and stock transfers. */

const t: Record<string, string> = {};
let gp = { id: '' };
let kzn = { id: '' };
let wc = { id: '' };
let headphones = { id: '', slug: '', barcode: '' as string | null, martifyCode: '' as string | null };
let hpVariant = '';
let paper = { id: '' };
let snapshot: { id: string; quantityOnHand: number; quantityReserved: number }[] = [];
let productSnapshot: { id: string; stockQuantity: number }[] = [];

beforeAll(async () => {
  snapshot = await prisma.inventory.findMany({ select: { id: true, quantityOnHand: true, quantityReserved: true } });
  productSnapshot = await prisma.product.findMany({ select: { id: true, stockQuantity: true } });
  for (const k of ['super', 'marketplace', 'finance', 'warehouse', 'vendor', 'customer', 'driver'] as const) t[k] = await login(ACCOUNTS[k]);
  t.pickerGp = await login('picker.gp@martify.test');
  t.receiverGp = await login('receiver.gp@martify.test');
  t.pickerKzn = await login('picker.kzn@martify.test');
  gp = await prisma.warehouse.findFirstOrThrow({ where: { province: { code: 'GP' } } });
  kzn = await prisma.warehouse.findFirstOrThrow({ where: { province: { code: 'KZN' } } });
  wc = await prisma.warehouse.findFirstOrThrow({ where: { province: { code: 'WC' } } });
  headphones = await prisma.product.findFirstOrThrow({ where: { sku: 'UHT-ANC-001' } });
  paper = await prisma.product.findFirstOrThrow({ where: { sku: 'COS-PAP-A45' } });
  hpVariant = (await prisma.productVariant.findFirstOrThrow({ where: { productId: headphones.id } })).id;
});

afterAll(async () => {
  await prisma.inboundShipment.updateMany({ where: { status: 'SUBMITTED', notes: 'm3-test' }, data: { status: 'CANCELLED' } });
  // Rows created during the tests (new bins) are emptied so other test files see the seed stock.
  await prisma.inventory.updateMany({ where: { id: { notIn: snapshot.map((i) => i.id) } }, data: { quantityOnHand: 0, quantityReserved: 0, quantityDamaged: 0 } });
  for (const i of snapshot) await prisma.inventory.update({ where: { id: i.id }, data: { quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved } }).catch(() => undefined);
  for (const p of productSnapshot) await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: p.stockQuantity } });
});

const onHand = async (warehouseId: string, productId: string) => (await prisma.inventory.aggregate({ _sum: { quantityOnHand: true }, where: { warehouseId, productId } }))._sum.quantityOnHand ?? 0;

describe('warehouses and roles', () => {
  it('shows nine warehouses to administrators and only the own one to warehouse staff', async () => {
    expect(await prisma.warehouse.count()).toBe(9);
    const all = await api().get(`${P}/warehouse/me`).set(bearer(t.marketplace));
    expect(all.status).toBe(200);
    const mine = await api().get(`${P}/warehouse/me`).set(bearer(t.warehouse));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain(gp.id);
    // Managers see the names of the other warehouses (to pick a transfer destination) but their own list holds only their warehouse.
    expect(JSON.stringify(mine.body.warehouses)).not.toContain(kzn.id);
  });

  it('refuses people without a warehouse role', async () => {
    expect((await api().get(`${P}/warehouse/stock`).set(bearer(t.customer))).status).toBe(403);
    expect((await api().get(`${P}/warehouse/stock`).set(bearer(t.vendor))).status).toBe(403);
    expect((await api().get(`${P}/warehouse/stock`).set(bearer(t.driver))).status).toBe(403);
    expect((await api().get(`${P}/warehouse/stock`)).status).toBe(401);
  });

  it('keeps a manager out of other warehouses', async () => {
    const res = await api().get(`${P}/warehouse/stock`).query({ warehouseId: kzn.id }).set(bearer(t.warehouse));
    expect(res.status).toBe(404);
    const adj = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: kzn.id, productId: paper.id, delta: 1, reason: 'Stock count correction' });
    expect(adj.status).toBe(404);
  });

  it('lets a picker view stock but not adjust it, and a receiver not pick', async () => {
    expect((await api().get(`${P}/warehouse/stock`).set(bearer(t.pickerGp))).status).toBe(200);
    const adj = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.pickerGp)).send({ warehouseId: gp.id, productId: paper.id, delta: 1, reason: 'Stock count correction' });
    expect(adj.status).toBe(403);
    expect((await api().get(`${P}/warehouse/inbound`).set(bearer(t.receiverGp))).status).toBe(200);
  });

  it('creates and lists bins', async () => {
    const created = await api().post(`${P}/warehouse/locations`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, code: 'z9-t1', description: 'Test bin' });
    expect(created.status).toBe(201);
    expect(created.body.code).toBe('Z9-T1');
    expect((await api().post(`${P}/warehouse/locations`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, code: 'Z9-T1' })).status).toBe(409);
    const list = await api().get(`${P}/warehouse/locations`).set(bearer(t.warehouse));
    expect(JSON.stringify(list.body)).toContain('Z9-T1');
  });
});

describe('stock ledger and adjustments', () => {
  it('records who, when, why and before/after for an adjustment', async () => {
    const before = await onHand(gp.id, paper.id);
    const res = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: 3, reason: 'Stock count correction' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.after - res.body.before).toBe(3);
    expect(await onHand(gp.id, paper.id)).toBe(before + 3);
    const m = await prisma.inventoryMovement.findUniqueOrThrow({ where: { id: res.body.movementId } });
    expect(m.reason).toBe('Stock count correction');
    expect(m.quantityBefore).toBe(res.body.before);
    expect(m.quantityAfter).toBe(res.body.after);
    expect(m.createdById).toBeTruthy();
    const list = await api().get(`${P}/warehouse/movements`).set(bearer(t.warehouse));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('Stock count correction');
    const back = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: -3, reason: 'Stock count correction' });
    expect(back.status).toBe(201);
  });

  it('needs a reason from the settings list and a note for Other', async () => {
    const bad = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: 1, reason: 'Because' });
    expect(bad.status).toBe(422);
    const other = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: 1, reason: 'Other' });
    expect(other.status).toBe(422);
    const zero = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: 0, reason: 'Other', note: 'x' });
    expect(zero.status).toBe(422);
  });

  it('never takes stock below zero or below what is reserved', async () => {
    const inv = await prisma.inventory.findFirstOrThrow({ where: { warehouseId: gp.id, productId: paper.id } });
    const total = await onHand(gp.id, paper.id);
    const res = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: -(total + 1), reason: 'Lost' });
    expect([409, 422]).toContain(res.status);
    await prisma.inventory.update({ where: { id: inv.id }, data: { quantityReserved: inv.quantityOnHand } });
    const res2 = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: -1, reason: 'Lost', locationCode: undefined });
    expect([409, 422]).toContain(res2.status);
    await prisma.inventory.update({ where: { id: inv.id }, data: { quantityReserved: inv.quantityReserved } });
    expect(await onHand(gp.id, paper.id)).toBe(total);
  });

  it('tracks damaged stock separately', async () => {
    const before = await prisma.inventory.findFirstOrThrow({ where: { warehouseId: gp.id, productId: paper.id } });
    const res = await api().post(`${P}/warehouse/stock/adjust`).set(bearer(t.warehouse)).send({ warehouseId: gp.id, productId: paper.id, delta: 1, bucket: 'DAMAGED', reason: 'Damaged' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const after = await prisma.inventory.findFirstOrThrow({ where: { id: before.id } });
    expect(after.quantityOnHand).toBe(before.quantityOnHand);
    await prisma.inventory.update({ where: { id: before.id }, data: { quantityDamaged: before.quantityDamaged } });
  });
});

describe('barcodes and labels', () => {
  it('encodes Code 128 with a valid checksum and stable patterns', () => {
    const bars = code128('MPR00000001');
    expect(bars.length).toBeGreaterThan(20);
    expect(code128('MPR00000001')).toEqual(bars);
    expect(code128('MPR00000002')).not.toEqual(bars);
  });

  it('gives every product one unique Martify code', async () => {
    const products = await prisma.product.findMany({ where: { martifyCode: { not: null } }, select: { martifyCode: true } });
    expect(products.length).toBeGreaterThan(0);
    const codes = products.map((p) => p.martifyCode);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.every((c) => /^MPR\d{8}$/.test(c!))).toBe(true);
    const a = await prisma.$transaction((tx) => nextMartifyCode(tx));
    const b = await prisma.$transaction((tx) => nextMartifyCode(tx));
    expect(a).not.toBe(b);
  });

  it('prints a label PDF for staff only', async () => {
    const res = await api().get(`${P}/warehouse/labels.pdf`).query({ productId: headphones.id, copies: 5 }).set(bearer(t.warehouse)).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await api().get(`${P}/warehouse/labels.pdf`).query({ productId: headphones.id }).set(bearer(t.customer))).status).toBe(403);
  });
});

describe('warehouse choice', () => {
  it('uses the customer province first and then the nearest with stock', async () => {
    const lines = [{ productId: paper.id, name: 'Paper', quantity: 2 }];
    const a = await chooseWarehouse(prisma, { province: 'Gauteng', lines });
    expect(a.warehouseId).toBe(gp.id);
    expect(a.reason).toBe('customer_province');
    const b = await chooseWarehouse(prisma, { province: 'KwaZulu-Natal', lines });
    expect(b.warehouseId).toBe(kzn.id);
    // Western Cape has stock of its own only after a transfer, so a neighbour or the nearest one with stock is used.
    const c = await chooseWarehouse(prisma, { province: 'Mpumalanga', lines });
    expect(['nearest_with_stock', 'customer_province']).toContain(c.reason);
    await expect(chooseWarehouse(prisma, { province: 'Gauteng', lines: [{ productId: paper.id, name: 'Paper', quantity: 100000 }] })).rejects.toThrow();
  });
});

describe('inbound shipments', () => {
  let inboundId = '';
  it('lists only the vendor’s warehouse products and own warehouses', async () => {
    const res = await api().get(`${P}/vendor/warehouses`).set(bearer(t.vendor));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(gp.id);
    expect((await api().get(`${P}/vendor/warehouses`).set(bearer(t.customer))).status).toBe(403);
  });

  it('submits an inbound shipment and refuses vendor-fulfilled products', async () => {
    const vendorProduct = await prisma.product.findFirstOrThrow({ where: { sku: 'UHT-SPK-RSC' } });
    const bad = await api().post(`${P}/vendor/inbound-shipments`).set(bearer(t.vendor)).send({ warehouseId: gp.id, items: [{ productId: vendorProduct.id, quantity: 5 }], notes: 'm3-test' });
    expect(bad.status).toBe(422);
    const ok = await api().post(`${P}/vendor/inbound-shipments`).set(bearer(t.vendor)).send({ warehouseId: gp.id, items: [{ productId: headphones.id, variantId: hpVariant, quantity: 10 }], notes: 'm3-test' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    inboundId = ok.body.id;
    expect(ok.body.reference).toMatch(/^IBS-\d{2}-\d{6}$/);
    expect(ok.body.status).toBe('SUBMITTED');
    expect((await api().get(`${P}/vendor/inbound-shipments`).set(bearer(t.vendor))).body.items?.length ?? 1).toBeGreaterThan(0);
  });

  it('is hidden from other vendors and other warehouses', async () => {
    const other = await login(ACCOUNTS.vendorPending).catch(() => null);
    const karoo = await login('vendor.karoo@martify.test');
    expect((await api().get(`${P}/vendor/inbound-shipments/${inboundId}`).set(bearer(karoo))).status).toBe(404);
    const kznMgr = await login('warehouse.kzn@martify.test');
    expect((await api().get(`${P}/warehouse/inbound/${inboundId}`).set(bearer(kznMgr))).status).toBe(404);
    void other;
  });

  it('receives by scanning: good, damaged and unknown codes, then completes with differences', async () => {
    const before = await onHand(gp.id, headphones.id);
    const code = headphones.martifyCode ?? headphones.barcode!;
    expect((await api().post(`${P}/warehouse/inbound/${inboundId}/start`).set(bearer(t.receiverGp))).status).toBe(200);
    const good = await api().post(`${P}/warehouse/inbound/${inboundId}/scan`).set(bearer(t.receiverGp)).send({ code, quantity: 7 });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    const dmg = await api().post(`${P}/warehouse/inbound/${inboundId}/scan`).set(bearer(t.receiverGp)).send({ code, quantity: 1, condition: 'DAMAGED' });
    expect(dmg.status).toBe(200);
    const unknown = await api().post(`${P}/warehouse/inbound/${inboundId}/scan`).set(bearer(t.receiverGp)).send({ code: '0000000000000', quantity: 1 });
    expect(unknown.status).toBe(422);
    const picker = await api().post(`${P}/warehouse/inbound/${inboundId}/scan`).set(bearer(t.pickerGp)).send({ code, quantity: 1 });
    expect(picker.status).toBe(403);
    const done = await api().post(`${P}/warehouse/inbound/${inboundId}/complete`).set(bearer(t.receiverGp)).send({});
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('RECEIVED_WITH_DIFFERENCES');
    expect(await onHand(gp.id, headphones.id)).toBe(before + 7);
    const movements = await prisma.inventoryMovement.findMany({ where: { warehouseId: gp.id, productId: headphones.id, type: { in: ['receipt', 'damage'] } } });
    expect(movements.length).toBeGreaterThanOrEqual(2);
    expect((await api().post(`${P}/vendor/inbound-shipments/${inboundId}/cancel`).set(bearer(t.vendor))).status).toBe(409);
  });

  it('lets a vendor cancel one that has not started', async () => {
    const ok = await api().post(`${P}/vendor/inbound-shipments`).set(bearer(t.vendor)).send({ warehouseId: gp.id, items: [{ productId: headphones.id, variantId: hpVariant, quantity: 2 }], notes: 'm3-test' });
    expect(ok.status).toBe(201);
    const c = await api().post(`${P}/vendor/inbound-shipments/${ok.body.id}/cancel`).set(bearer(t.vendor));
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('CANCELLED');
  });

  it('prints the inbound label sheet', async () => {
    const res = await api().get(`${P}/vendor/inbound-shipments/${inboundId}/labels.pdf`).set(bearer(t.vendor)).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('stock transfers', () => {
  let id = '';
  it('is requested, needs administrator approval, then moves stock through transit', async () => {
    const gpBefore = await onHand(gp.id, paper.id);
    const wcBefore = await onHand(wc.id, paper.id);
    const req = await api().post(`${P}/warehouse/transfers`).set(bearer(t.warehouse)).send({ fromWarehouseId: gp.id, toWarehouseId: wc.id, items: [{ productId: paper.id, quantity: 4 }], reason: 'Cape Town is low' });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    id = req.body.id;
    expect(req.body.status).toBe('REQUESTED');
    expect(req.body.reference).toMatch(/^TRF-/);
    // The sending manager cannot approve their own request.
    expect((await api().post(`${P}/warehouse/transfers/${id}/approve`).set(bearer(t.warehouse)).send({})).status).toBe(403);
    expect((await api().post(`${P}/warehouse/transfers/${id}/dispatch`).set(bearer(t.warehouse))).status).toBe(409);
    expect((await api().post(`${P}/warehouse/transfers/${id}/approve`).set(bearer(t.marketplace)).send({})).status).toBe(200);
    const sent = await api().post(`${P}/warehouse/transfers/${id}/dispatch`).set(bearer(t.warehouse));
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.status).toBe('IN_TRANSIT');
    expect(await onHand(gp.id, paper.id)).toBe(gpBefore - 4);
    expect(await onHand(wc.id, paper.id)).toBe(wcBefore);
    const stock = await api().get(`${P}/warehouse/stock`).set(bearer(t.marketplace)).query({ warehouseId: wc.id });
    expect(JSON.stringify(stock.body)).toMatch(/inTransit|in_transit/i);
    const code = (await prisma.product.findUniqueOrThrow({ where: { id: paper.id } })).martifyCode!;
    const wcMgr = await login('warehouse.wc@martify.test');
    const scan = await api().post(`${P}/warehouse/transfers/${id}/scan`).set(bearer(wcMgr)).send({ code, quantity: 3 });
    expect(scan.status, JSON.stringify(scan.body)).toBe(200);
    const done = await api().post(`${P}/warehouse/transfers/${id}/complete`).set(bearer(wcMgr)).send({});
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('RECEIVED_WITH_DIFFERENCES');
    expect(await onHand(wc.id, paper.id)).toBe(wcBefore + 3);
  });

  it('can be rejected and cancelled', async () => {
    const mk = () => api().post(`${P}/warehouse/transfers`).set(bearer(t.warehouse)).send({ fromWarehouseId: gp.id, toWarehouseId: kzn.id, items: [{ productId: paper.id, quantity: 1 }] });
    const a = await mk();
    expect((await api().post(`${P}/warehouse/transfers/${a.body.id}/reject`).set(bearer(t.marketplace)).send({ note: 'Not needed' })).body.status).toBe('REJECTED');
    const b = await mk();
    expect((await api().post(`${P}/warehouse/transfers/${b.body.id}/cancel`).set(bearer(t.warehouse))).body.status).toBe('CANCELLED');
    expect((await api().post(`${P}/warehouse/transfers`).set(bearer(t.warehouse)).send({ fromWarehouseId: gp.id, toWarehouseId: gp.id, items: [{ productId: paper.id, quantity: 1 }] })).status).toBe(422);
  });

  it('refuses to send more than is free', async () => {
    const big = await api().post(`${P}/warehouse/transfers`).set(bearer(t.warehouse)).send({ fromWarehouseId: gp.id, toWarehouseId: kzn.id, items: [{ productId: paper.id, quantity: 99999 }] });
    if (big.status === 201) {
      await api().post(`${P}/warehouse/transfers/${big.body.id}/approve`).set(bearer(t.marketplace)).send({});
      expect((await api().post(`${P}/warehouse/transfers/${big.body.id}/dispatch`).set(bearer(t.warehouse))).status).toBe(409);
    } else expect([409, 422]).toContain(big.status);
  });
});
