import { beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';
import { buildItn } from '../src/modules/commerce/payments';
import { formBody } from '../src/modules/commerce/payfast';
import { reserveLine } from '../src/modules/commerce/stock';
import { expireUnpaidOrders } from '../src/modules/commerce/orders';

/**
 * Module 2 end to end on the test database: cart, three-vendor checkout, master order and
 * sub-orders, stock reservation, PayFast ITN, invoices, status engine, coupons and access rules.
 */

const KAROO = 'vendor.karoo@martify.test';
const COASTAL = 'vendor.coastal@martify.test';
const tokens: Record<string, string> = {};
let homeAddressId = '';

async function fillCart(token: string, items: { slug: string; quantity: number }[]) {
  await api().delete(`${P}/cart`).set(bearer(token)).expect(200);
  for (const it of items) {
    const res = await api().post(`${P}/cart/items`).set(bearer(token)).send({ productId: it.slug, quantity: it.quantity });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }
}

async function checkout(token: string, body: Record<string, unknown> = {}) {
  return api().post(`${P}/checkout`).set(bearer(token)).send({ deliveryMethod: 'HOME_DELIVERY', addressId: homeAddressId, acceptTerms: true, ...body });
}

async function sendItn(pairs: [string, string][]) {
  return api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(pairs));
}

async function paymentFor(orderNumber: string) {
  return prisma.payment.findFirstOrThrow({ where: { order: { orderNumber } }, orderBy: { createdAt: 'desc' } });
}

async function payOrder(orderNumber: string) {
  const payment = await paymentFor(orderNumber);
  const res = await sendItn(buildItn(payment, { status: 'COMPLETE', orderNumber }));
  expect(res.status).toBe(200);
  return payment;
}

const THREE_VENDORS = [
  { slug: 'fluted-stoneware-vase', quantity: 2 }, // Ubuntu, VAT registered, ships itself
  { slug: 'rooibos-linen-tea-towels-3', quantity: 1 }, // Karoo, not VAT registered
  { slug: 'mop-and-bucket-set', quantity: 1 }, // Coastal, VAT registered
];

beforeAll(async () => {
  tokens.customer = await login(ACCOUNTS.customer);
  tokens.ubuntu = await login(ACCOUNTS.vendor);
  tokens.karoo = await login(KAROO);
  tokens.coastal = await login(COASTAL);
  tokens.marketplace = await login(ACCOUNTS.marketplace);
  tokens.finance = await login(ACCOUNTS.finance);
  const reg = await api().post(`${P}/auth/register`).send({ firstName: 'Other', lastName: 'Buyer', email: 'other.buyer@example.test', mobile: '082 555 0133', password: 'Secret123', acceptTerms: true });
  expect(reg.status).toBe(201);
  tokens.other = reg.body.token;
  const user = await prisma.user.findUniqueOrThrow({ where: { email: ACCOUNTS.customer }, include: { customer: { include: { addresses: true } } } });
  homeAddressId = user.customer!.addresses.find((a) => a.label === 'Home')!.id;
});

describe('cart and checkout', () => {
  it('merges a guest cart at sign-in, keeping the larger quantity', async () => {
    await api().delete(`${P}/cart`).set(bearer(tokens.customer)).expect(200);
    await api().post(`${P}/cart/items`).set(bearer(tokens.customer)).send({ productId: 'fluted-stoneware-vase', quantity: 3 }).expect(201);
    const res = await api().post(`${P}/cart/merge`).set(bearer(tokens.customer)).send({
      items: [{ productId: 'fluted-stoneware-vase', quantity: 1 }, { productId: 'rooibos-linen-tea-towels-3', quantity: 2 }, { productId: 'no-such-product', quantity: 1 }],
    });
    expect(res.status).toBe(200);
    const qty = Object.fromEntries(res.body.items.map((i: { productId: string; quantity: number }) => [i.productId, i.quantity]));
    expect(qty).toEqual({ 'fluted-stoneware-vase': 3, 'rooibos-linen-tea-towels-3': 2 });
    expect(res.body.skipped).toHaveLength(1);
  });

  it('prices a guest cart on the server, with the live promotion price', async () => {
    const variant = await prisma.productVariant.findFirstOrThrow({ where: { product: { slug: 'waffle-organic-cotton-throw' } } });
    const noOption = await api().post(`${P}/cart/preview`).send({ items: [{ productId: 'waffle-organic-cotton-throw', quantity: 1 }] });
    expect(noOption.body.canCheckout).toBe(false);
    const res = await api().post(`${P}/cart/preview`).send({ items: [{ productId: 'waffle-organic-cotton-throw', variantId: variant.id, quantity: 1 }] });
    expect(res.status).toBe(200);
    expect(res.body.canCheckout).toBe(true);
    expect(res.body.items[0].unitPrice).toBe(749); // Today's Deal (normal price 899)
    expect(res.body.promoSavings).toBe(150);
  });

  it('splits one checkout into a master order and one sub-order per vendor, with server totals', async () => {
    await fillCart(tokens.customer, THREE_VENDORS);
    const vaseStock = (await prisma.product.findUniqueOrThrow({ where: { slug: 'fluted-stoneware-vase' } })).stockQuantity;
    const quote = await api().post(`${P}/checkout/quote`).set(bearer(tokens.customer)).send({ deliveryMethod: 'HOME_DELIVERY' });
    expect(quote.status).toBe(200);
    expect(quote.body.canCheckout).toBe(true);
    expect(quote.body.parcels).toHaveLength(3);

    // Totals sent by the browser are ignored: the server prices the cart again.
    const res = await checkout(tokens.customer, { total: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.order.total).toBe(quote.body.total);
    expect(res.body.payment.amount).toBe(quote.body.total);
    expect(res.body.redirect.fields.signature).toMatch(/^[0-9a-f]{32}$/);
    expect(res.body.redirect.fields.notify_url).toMatch(/\/api\/v1\/payments\/payfast\/itn$/);

    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: res.body.order.orderNumber }, include: { subOrders: { include: { items: true, vendor: true } } } });
    expect(order.status).toBe('PENDING_PAYMENT');
    expect(order.subOrders).toHaveLength(3);
    expect(new Set(order.subOrders.map((s) => s.trackingNumber)).size).toBe(3);
    const sum = (f: (s: (typeof order.subOrders)[number]) => unknown) => order.subOrders.reduce((a, s) => a + Math.round(Number(f(s)) * 100), 0);
    expect(sum((s) => s.total)).toBe(Math.round(Number(order.total) * 100));
    expect(sum((s) => s.deliveryFee)).toBe(Math.round(Number(order.deliveryFee) * 100));
    for (const s of order.subOrders) {
      expect(s.status).toBe('PENDING_PAYMENT');
      expect(Number(s.vendorAmount) + Number(s.commissionAmount)).toBeCloseTo(Number(s.subtotal) - Number(s.discount) + Number(s.discountMartify), 2);
      if (!s.vendor.vatRegistered) expect(Number(s.vatAmount)).toBe(0);
      else expect(Number(s.vatAmount)).toBeGreaterThan(0);
    }
    // Stock is held at once.
    expect((await prisma.product.findUniqueOrThrow({ where: { slug: 'fluted-stoneware-vase' } })).stockQuantity).toBe(vaseStock - 2);
    expect(await prisma.stockReservation.count({ where: { orderId: order.id, status: 'ACTIVE' } })).toBe(3);
  });
});

describe('PayFast ITN', () => {
  let orderNumber = '';
  beforeAll(async () => {
    await fillCart(tokens.customer, THREE_VENDORS);
    orderNumber = (await checkout(tokens.customer)).body.order.orderNumber;
  });

  it('rejects a wrong signature and a wrong amount, and leaves the order unpaid', async () => {
    const payment = await paymentFor(orderNumber);
    expect((await sendItn(buildItn(payment, { status: 'COMPLETE', orderNumber, badSignature: true }))).status).toBe(400);
    expect((await sendItn(buildItn(payment, { status: 'COMPLETE', orderNumber, amount: 1 }))).status).toBe(400);
    const tampered = buildItn(payment, { status: 'COMPLETE', orderNumber }).map(([k, v]) => [k, k === 'amount_gross' ? '1.00' : v] as [string, string]);
    expect((await sendItn(tampered)).status).toBe(400);
    expect((await prisma.order.findUniqueOrThrow({ where: { orderNumber } })).paymentState).toBe('UNPAID');
    // Every attempt is logged; a bad signature is not linked to the payment, since its fields cannot be trusted.
    expect(await prisma.paymentNotification.count({ where: { paymentId: payment.id, result: 'rejected' } })).toBe(1);
    expect(await prisma.paymentNotification.count({ where: { result: 'rejected', reason: 'Signature does not match' } })).toBeGreaterThanOrEqual(2);
  });

  it('the browser return page never marks an order paid', async () => {
    const res = await api().get(`${P}/account/orders/${orderNumber}/payment-status`).set(bearer(tokens.customer));
    expect(res.status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { orderNumber } })).paymentState).toBe('UNPAID');
  });

  it('a valid ITN marks the order paid once; a replay changes nothing', async () => {
    const payment = await paymentFor(orderNumber);
    const pairs = buildItn(payment, { status: 'COMPLETE', orderNumber, pfPaymentId: '1234567' });
    const first = await sendItn(pairs);
    expect(first.status).toBe(200);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber }, include: { subOrders: true } });
    expect(order.paymentState).toBe('PAID');
    expect(order.subOrders.every((s) => s.status === 'AWAITING_VENDOR_PROCESSING')).toBe(true);
    expect(await prisma.stockReservation.count({ where: { orderId: order.id, status: 'COMMITTED' } })).toBe(3);
    const invoices = await prisma.invoice.count({ where: { orderId: order.id } });
    expect(invoices).toBe(3);

    const replay = await sendItn(pairs);
    expect(replay.status).toBe(200);
    expect(await prisma.invoice.count({ where: { orderId: order.id } })).toBe(3);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.id, toStatus: 'PAYMENT_CONFIRMED', vendorOrderId: { not: null } } })).toBe(3);
    const results = (await prisma.paymentNotification.findMany({ where: { paymentId: payment.id, result: { not: 'rejected' } } })).map((n) => n.result);
    expect(results).toEqual(['processed', 'duplicate']);
    // The paid cart lines are removed from the cart.
    expect((await api().get(`${P}/cart`).set(bearer(tokens.customer))).body.items).toHaveLength(0);
  });

  it('a failed payment releases the reserved warehouse stock', async () => {
    const inv = async () => (await prisma.inventory.findFirstOrThrow({ where: { product: { slug: 'packing-tape-6-rolls' }, warehouse: { code: 'WH-GP-01' } } })).quantityReserved;
    await fillCart(tokens.customer, [{ slug: 'packing-tape-6-rolls', quantity: 2 }]);
    const before = await inv();
    // Retail Point collection, chosen by its code: the lower collection fee applies.
    const quote = await api().post(`${P}/checkout/quote`).set(bearer(tokens.customer)).send({ deliveryMethod: 'RETAIL_POINT', retailPointId: 'RP-GP-0001' });
    expect(quote.body.deliveryFee).toBe(quote.body.deliveryOptions.retailPoint.fee);
    expect(quote.body.deliveryOptions.retailPoint.fee).toBeLessThan(quote.body.deliveryOptions.homeDelivery.fee);
    const res = await checkout(tokens.customer, { deliveryMethod: 'RETAIL_POINT', retailPointId: 'rp-gp-0001', addressId: null });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.order.retailPoint.code).toBe('RP-GP-0001');
    expect(await inv()).toBe(before + 2);
    const payment = await paymentFor(res.body.order.orderNumber);
    expect((await sendItn(buildItn(payment, { status: 'FAILED', orderNumber: res.body.order.orderNumber }))).status).toBe(200);
    expect(await inv()).toBe(before);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: res.body.order.orderNumber }, include: { subOrders: true } });
    expect(order.paymentState).toBe('FAILED');
    expect(order.subOrders[0].status).toBe('PAYMENT_FAILED');
  });
});

describe('stock reservation', () => {
  it('never sells the last units twice, even when two checkouts race', async () => {
    const product = await prisma.product.findUniqueOrThrow({ where: { slug: 'hardwood-garden-trowel' } });
    const item = await prisma.orderItem.findFirstOrThrow({ include: { vendorOrder: true } });
    const attempt = () =>
      prisma.$transaction(async (tx) => reserveLine(tx, { orderId: item.vendorOrder.orderId, vendorOrderId: item.vendorOrderId, orderItemId: item.id, productId: product.id, productName: product.name, quantity: product.stockQuantity, fulfilment: 'VENDOR', province: null, expiresAt: new Date(Date.now() + 60_000) }));
    const results = await Promise.allSettled([attempt(), attempt(), attempt()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(0);
    // Put the stock back for the other tests.
    await prisma.stockReservation.deleteMany({ where: { productId: product.id } });
    await prisma.product.update({ where: { id: product.id }, data: { stockQuantity: product.stockQuantity } });
  });

  it('releases stock when the reservation expires (background job)', async () => {
    await fillCart(tokens.customer, [{ slug: 'rooibos-linen-tea-towels-3', quantity: 2 }]);
    const stock = async () => (await prisma.product.findUniqueOrThrow({ where: { slug: 'rooibos-linen-tea-towels-3' } })).stockQuantity;
    const before = await stock();
    const res = await checkout(tokens.customer);
    expect(res.status).toBe(201);
    expect(await stock()).toBe(before - 2);
    await prisma.order.update({ where: { orderNumber: res.body.order.orderNumber }, data: { reservationExpiresAt: new Date(Date.now() - 1000) } });
    await prisma.stockReservation.updateMany({ where: { order: { orderNumber: res.body.order.orderNumber } }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const { expired } = await expireUnpaidOrders();
    expect(expired).toBeGreaterThanOrEqual(1);
    expect(await stock()).toBe(before);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: res.body.order.orderNumber } });
    expect(order.status).toBe('CANCELLED');
  });
});

describe('coupons', () => {
  it('refuses expired coupons and enforces the minimum spend', async () => {
    await fillCart(tokens.customer, [{ slug: 'hardwood-garden-trowel', quantity: 1 }]);
    const expired = await api().post(`${P}/coupons/validate`).set(bearer(tokens.customer)).send({ code: 'expired5' });
    expect(expired.status).toBe(200);
    expect(expired.body.valid).toBe(false);
    expect(expired.body.message).toMatch(/expired/i);
    const small = await api().post(`${P}/coupons/validate`).set(bearer(tokens.customer)).send({ code: 'WELCOME10' });
    expect(small.body.valid).toBe(false);
    expect(small.body.message).toMatch(/Spend at least R300/);
  });

  it('applies a coupon at checkout and enforces the per-customer limit', async () => {
    await fillCart(tokens.customer, [{ slug: 'fluted-stoneware-vase', quantity: 1 }]);
    const ok = await api().post(`${P}/coupons/validate`).set(bearer(tokens.customer)).send({ code: 'WELCOME10' });
    expect(ok.body.valid).toBe(true);
    expect(ok.body.discount).toBe(74.9);
    const placed = await checkout(tokens.customer, { couponCode: 'welcome10' });
    expect(placed.status).toBe(201);
    expect(placed.body.order.discount).toBe(74.9);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { code: 'WELCOME10' } })).usedCount).toBe(1);
    await fillCart(tokens.customer, [{ slug: 'fluted-stoneware-vase', quantity: 1 }]);
    const again = await api().post(`${P}/coupons/validate`).set(bearer(tokens.customer)).send({ code: 'WELCOME10' });
    expect(again.body.valid).toBe(false);
    expect((await checkout(tokens.customer, { couponCode: 'WELCOME10' })).status).toBe(409);
  });

  it('admins cannot create coupons above the limits in settings, and every change is audited', async () => {
    const base = { code: 'BIG90', type: 'PERCENTAGE', value: 90, startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 86_400_000).toISOString() };
    const tooBig = await api().post(`${P}/admin/coupons`).set(bearer(tokens.marketplace)).send(base);
    expect(tooBig.status).toBe(422);
    const ok = await api().post(`${P}/admin/coupons`).set(bearer(tokens.marketplace)).send({ ...base, code: 'TEST20', value: 20, usageLimit: 1 });
    expect(ok.status).toBe(201);
    expect(ok.body.code).toBe('TEST20');
    expect(await prisma.auditLog.count({ where: { action: 'coupon.create', entityId: ok.body.id } })).toBe(1);
  });
});

describe('order status engine', () => {
  let orderNumber = '';
  let ubuntuSub = '';
  beforeAll(async () => {
    await fillCart(tokens.customer, THREE_VENDORS);
    orderNumber = (await checkout(tokens.customer)).body.order.orderNumber;
    await payOrder(orderNumber);
    const ubuntu = await prisma.vendor.findUniqueOrThrow({ where: { slug: 'ubuntu-home-and-tech' } });
    ubuntuSub = (await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber }, vendorId: ubuntu.id } })).id;
  });

  it('allows only valid moves and records time, actor and reason', async () => {
    const skip = await api().post(`${P}/vendor/orders/${ubuntuSub}/status`).set(bearer(tokens.ubuntu)).send({ status: 'DELIVERED' });
    expect([403, 409]).toContain(skip.status);
    const ok = await api().post(`${P}/vendor/orders/${ubuntuSub}/status`).set(bearer(tokens.ubuntu)).send({ status: 'PROCESSING', reason: 'Packing now' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const h = await prisma.orderStatusHistory.findFirstOrThrow({ where: { vendorOrderId: ubuntuSub, toStatus: 'PROCESSING' } });
    expect(h.fromStatus).toBe('AWAITING_VENDOR_PROCESSING');
    expect(h.reason).toBe('Packing now');
    expect(h.actorRole).toBe('VENDOR');
    expect(h.actorId).toBeTruthy();
    expect(h.createdAt).toBeInstanceOf(Date);
    // Master status follows the least advanced parcel.
    expect((await prisma.order.findUniqueOrThrow({ where: { orderNumber } })).status).toBe('AWAITING_VENDOR_PROCESSING');

    const adminBad = await api().post(`${P}/admin/orders/${orderNumber}/sub-orders/${ubuntuSub}/status`).set(bearer(tokens.marketplace)).send({ status: 'REFUNDED' });
    expect(adminBad.status).toBe(409);
  });

  it('customers can cancel a parcel until packing starts, and are refunded', async () => {
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber }, include: { subOrders: { include: { vendor: true } } } });
    const ubuntu = order.subOrders.find((s) => s.id === ubuntuSub)!;
    const karoo = order.subOrders.find((s) => s.vendor.slug === 'karoo-craft-co')!;
    // Ubuntu's parcel is being packed: too late.
    const late = await api().post(`${P}/account/orders/${orderNumber}/cancel`).set(bearer(tokens.customer)).send({ reason: 'Changed my mind', parcels: [ubuntu.subOrderNumber] });
    expect(late.status).toBe(409);
    const stock = async () => (await prisma.product.findUniqueOrThrow({ where: { slug: 'rooibos-linen-tea-towels-3' } })).stockQuantity;
    const before = await stock();
    const ok = await api().post(`${P}/account/orders/${orderNumber}/cancel`).set(bearer(tokens.customer)).send({ reason: 'Changed my mind', parcels: [karoo.subOrderNumber] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await prisma.vendorOrder.findUniqueOrThrow({ where: { id: karoo.id } })).status).toBe('CANCELLED');
    expect(await stock()).toBe(before + 1);
    const refund = await prisma.refund.findFirstOrThrow({ where: { vendorOrderId: karoo.id } });
    expect(refund.status).toBe('COMPLETED');
    expect(Number(refund.amount)).toBe(Number(karoo.total));
  });

  it('a vendor can cancel an out-of-stock item; the customer is refunded for it', async () => {
    const coastal = await prisma.vendor.findUniqueOrThrow({ where: { slug: 'coastal-office-supply' } });
    const sub = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber }, vendorId: coastal.id }, include: { items: true } });
    const res = await api().post(`${P}/vendor/orders/${sub.id}/items/${sub.items[0].id}/cancel`).set(bearer(tokens.coastal)).send({ reason: 'Out of stock' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: sub.id }, include: { items: true } });
    expect(after.items[0].cancelledQty).toBe(1);
    expect(after.status).toBe('CANCELLED');
    expect((await prisma.product.findUniqueOrThrow({ where: { id: sub.items[0].productId } })).stockQuantity).toBe(0);
    expect(await prisma.refund.count({ where: { vendorOrderId: sub.id, status: 'COMPLETED' } })).toBeGreaterThanOrEqual(1);
    await prisma.product.update({ where: { id: sub.items[0].productId }, data: { stockQuantity: 15 } });
  });
});

describe('invoices', () => {
  it('are numbered in sequence with no gaps, in the vendor name, VAT only for VAT-registered vendors', async () => {
    const all = await prisma.invoice.findMany({ orderBy: { sequence: 'asc' } });
    expect(all.length).toBeGreaterThanOrEqual(6);
    all.forEach((inv, i) => {
      expect(inv.sequence).toBe(i + 1);
      expect(inv.invoiceNumber).toBe(`INV-${String(i + 1).padStart(6, '0')}`);
    });
    const karoo = await prisma.vendor.findUniqueOrThrow({ where: { slug: 'karoo-craft-co' } });
    const ubuntu = await prisma.vendor.findUniqueOrThrow({ where: { slug: 'ubuntu-home-and-tech' } });
    const k = all.find((i) => i.vendorId === karoo.id)!;
    const u = all.find((i) => i.vendorId === ubuntu.id)!;
    const ks = k.snapshot as { title: string; seller: { tradingName: string }; vatTotal: number };
    const us = u.snapshot as { title: string; seller: { tradingName: string }; vatTotal: number };
    expect(ks.title).toBe('Invoice');
    expect(ks.vatTotal).toBe(0);
    expect(ks.seller.tradingName).toMatch(/Karoo Craft/);
    expect(us.title).toBe('Tax invoice');
    expect(us.vatTotal).toBeGreaterThan(0);

    const pdf = await api().get(`${P}/account/invoices/${u.id}/pdf`).set(bearer(tokens.customer)).buffer(true).parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('roles and ownership', () => {
  it('a vendor sees only their own sub-orders', async () => {
    const karoo = await prisma.vendor.findUniqueOrThrow({ where: { slug: 'karoo-craft-co' } });
    const list = await api().get(`${P}/vendor/orders`).set(bearer(tokens.karoo));
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBeGreaterThan(0);
    const ids: string[] = list.body.items.map((s: { id: string }) => s.id);
    const own = await prisma.vendorOrder.findMany({ where: { id: { in: ids } } });
    expect(own.every((s) => s.vendorId === karoo.id)).toBe(true);
    const foreign = await prisma.vendorOrder.findFirstOrThrow({ where: { vendorId: { not: karoo.id }, status: { not: 'PENDING_PAYMENT' } } });
    expect((await api().get(`${P}/vendor/orders/${foreign.id}`).set(bearer(tokens.karoo))).status).toBe(404);
    expect((await api().post(`${P}/vendor/orders/${foreign.id}/status`).set(bearer(tokens.karoo)).send({ status: 'PROCESSING' })).status).toBe(404);
    const foreignInvoice = await prisma.invoice.findFirstOrThrow({ where: { vendorId: { not: karoo.id } } });
    expect((await api().get(`${P}/vendor/invoices/${foreignInvoice.id}/pdf`).set(bearer(tokens.karoo))).status).toBe(404);
  });

  it('a customer sees only their own orders and invoices', async () => {
    const theirs = await prisma.order.findFirstOrThrow({ where: { customer: { user: { email: ACCOUNTS.customer } } } });
    expect((await api().get(`${P}/account/orders`).set(bearer(tokens.other))).body.items).toHaveLength(0);
    expect((await api().get(`${P}/account/orders/${theirs.orderNumber}`).set(bearer(tokens.other))).status).toBe(404);
    expect((await api().post(`${P}/account/orders/${theirs.orderNumber}/cancel`).set(bearer(tokens.other)).send({ reason: 'Not mine' })).status).toBe(404);
    const inv = await prisma.invoice.findFirstOrThrow();
    expect((await api().get(`${P}/account/invoices/${inv.id}/pdf`).set(bearer(tokens.other))).status).toBe(404);
    expect((await api().get(`${P}/account/orders/${theirs.orderNumber}`).set(bearer(tokens.customer))).status).toBe(200);
  });

  it('customers and vendors cannot use the admin order screens; finance cannot change order status', async () => {
    for (const who of ['customer', 'ubuntu']) expect((await api().get(`${P}/admin/orders`).set(bearer(tokens[who]))).status, who).toBe(403);
    expect((await api().get(`${P}/admin/orders`).set(bearer(tokens.finance))).status).toBe(200);
    const o = await prisma.order.findFirstOrThrow({ include: { subOrders: true } });
    expect((await api().post(`${P}/admin/orders/${o.orderNumber}/sub-orders/${o.subOrders[0].id}/status`).set(bearer(tokens.finance)).send({ status: 'CANCELLED' })).status).toBe(403);
    expect((await api().get(`${P}/vendor/orders`).set(bearer(tokens.customer))).status).toBe(403);
  });

  it('public tracking needs the order number and the matching email', async () => {
    const o = await prisma.order.findFirstOrThrow({ where: { paymentState: 'PAID' } });
    const ok = await api().post(`${P}/track`).send({ orderNumber: o.orderNumber, email: o.email.toUpperCase() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain('line1');
    expect((await api().post(`${P}/track`).send({ orderNumber: o.orderNumber, email: 'someone@example.test' })).status).toBe(404);
  });
});
