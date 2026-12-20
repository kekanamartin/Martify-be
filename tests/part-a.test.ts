import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login, lastCode } from './helpers';
import { fillCart, homeAddressFor, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';
import { formatRand } from '../src/lib/money';
import { parseSaDateTime, toSaLocalInput } from '../src/lib/datetime';
import { renderInvoicePdf } from '../src/modules/commerce/invoices';
import { TEMPLATE_DEFAULTS } from '../src/services/notification-defaults';
import { emptyVariables, notifyProblems, render } from '../src/services/notifications';
import { readOutbox } from '../src/services/outbox';
import { salesCsv, salesQuery, salesReport } from '../src/modules/commerce/reports';
import { liveParcelMoney } from '../src/modules/commerce/views';

/** Part A: fixes to Modules 1 and 2. */

const tokens: Record<string, string> = {};
let address = '';
let stockSnapshot: { id: string; stockQuantity: number }[] = [];
let inventorySnapshot: { id: string; quantityOnHand: number; quantityReserved: number }[] = [];

/** The other test files assume the seed stock, so put it back when this file is done. */
afterAll(async () => {
  for (const p of stockSnapshot) await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: p.stockQuantity } });
  for (const i of inventorySnapshot) await prisma.inventory.update({ where: { id: i.id }, data: { quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved } });
  await prisma.couponRedemption.updateMany({ data: { active: false } });
});

beforeAll(async () => {
  stockSnapshot = await prisma.product.findMany({ select: { id: true, stockQuantity: true } });
  inventorySnapshot = await prisma.inventory.findMany({ select: { id: true, quantityOnHand: true, quantityReserved: true } });
  tokens.customer = await login(ACCOUNTS.customer);
  tokens.marketplace = await login(ACCOUNTS.marketplace);
  tokens.finance = await login(ACCOUNTS.finance);
  tokens.karoo = await login('vendor.karoo@martify.test');
  tokens.super = await login(ACCOUNTS.super);
  address = await homeAddressFor(ACCOUNTS.customer);
});

describe('money format (A5)', () => {
  it('uses R199.00 and R1 314.65 everywhere', () => {
    expect(formatRand(199)).toBe('R199.00');
    expect(formatRand(1314.65)).toBe('R1 314.65');
    expect(formatRand(1234567.5)).toBe('R1 234 567.50');
    expect(formatRand(0)).toBe('R0.00');
    expect(formatRand(null)).toBe('R0.00');
    expect(formatRand(-50)).toBe('-R50.00');
  });

  it('is used in the invoice PDF and in notifications', async () => {
    const pdf = renderInvoicePdf({
      snapshot: {
        title: 'Tax invoice', invoiceNumber: 'INV-1', issuedAt: new Date().toISOString(), orderNumber: 'MTF-26-AAAAAA', subOrderNumber: 'MTF-26-AAAAAA-1',
        seller: { tradingName: 'T', registeredName: 'T (Pty) Ltd', registrationNumber: null, vatRegistered: true, vatNumber: '4123456789', address: 'Street 1' },
        agentNote: '', buyer: { name: 'A B', email: 'a@b.test', address: null },
        lines: [{ description: 'Thing', sku: 'X', quantity: 1, unitPrice: 1314.65, discount: 0, vatRate: 15, vatAmount: 171.5, total: 1314.65 }],
        goodsTotal: 1314.65, vatTotal: 171.5, deliveryFee: 99, amountPaid: 1413.65,
      },
    } as never).toString('latin1');
    expect(pdf).toContain('R1 314.65');
    expect(pdf).toContain('R1 413.65');
    expect(pdf).not.toMatch(/R ?\d+,\d{2}/);
  });
});

describe('notification templates (A13)', () => {
  const SAMPLE: Record<string, string> = {};
  const sampleFor = (v: string) => SAMPLE[v] ?? `sample ${v}`;

  it('every template renders with sample data and no variable is empty', () => {
    for (const t of TEMPLATE_DEFAULTS) {
      const vars = Object.fromEntries(t.variables.map((v) => [v, sampleFor(v)]));
      expect(emptyVariables(t.key, vars), t.key).toEqual([]);
      const text = render(`${t.subject}\n${t.body}`, vars);
      expect(text, t.key).not.toMatch(/\{\{/);
      for (const v of t.variables) expect(text, `${t.key} uses {{${v}}}`).toContain(sampleFor(v));
      // Every placeholder in the text must be a declared variable.
      for (const m of `${t.subject}\n${t.body}`.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) expect(t.variables, `${t.key} {{${m[1]}}}`).toContain(m[1]);
    }
  });

  it('flags a variable that arrives empty', () => {
    expect(emptyVariables('support.reply', { firstName: 'A', reference: 'T', subject: 'S', message: '', ticketLink: 'x' })).toEqual(['message']);
    expect(emptyVariables('order.cancelled', { firstName: 'A', orderNumber: 'O', what: 'x', reason: 'r', refundText: '' })).toEqual([]);
  });

  it('a ticket reply email and notification carry the first 300 characters of the reply', async () => {
    const created = await api().post(`${P}/account/tickets`).set(bearer(tokens.customer)).send({ subject: 'Part A reply test', category: 'Other', message: 'Hello, please help.' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const long = 'We are looking into this for you. '.repeat(20);
    const res = await api().post(`${P}/admin/support/tickets/${created.body.reference}/reply`).set(bearer(tokens.marketplace)).send({ body: long });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const note = await prisma.notification.findFirstOrThrow({ where: { templateKey: 'support.reply', body: { contains: created.body.reference } }, orderBy: { createdAt: 'desc' } });
    expect(note.body).toContain(long.slice(0, 300));
    expect(note.body).not.toContain(long.slice(0, 301));
    expect(note.body).toContain('/account/tickets/');
    const mail = readOutbox(ACCOUNTS.customer).find((m) => m.subject.includes(created.body.reference));
    expect(mail?.text).toContain('We are looking into this for you.');
  });
});

describe('coupon messages (A18)', () => {
  it('say what the minimum spend applies to', async () => {
    await fillCart(tokens.customer, [{ slug: 'hardwood-garden-trowel', quantity: 1 }]); // R199, Karoo
    const res = await api().post(`${P}/checkout/quote`).set(bearer(tokens.customer)).send({ deliveryMethod: 'HOME_DELIVERY', couponCode: 'KAROO20' });
    expect(res.status).toBe(200);
    expect(res.body.coupon.message).toBe('Spend at least R200.00 on Karoo Craft Co. items to use this coupon.');
    const other = await api().post(`${P}/coupons/validate`).set(bearer(tokens.customer)).send({ code: 'SAVE50' });
    expect(other.body.message ?? other.body.problem ?? '').toMatch(/Spend at least R500.00 on your order/);
    // The vendor coupon names the vendor when no item of theirs is in the cart.
    await fillCart(tokens.customer, [{ slug: 'fluted-stoneware-vase', quantity: 1 }]);
    const none = await api().post(`${P}/checkout/quote`).set(bearer(tokens.customer)).send({ deliveryMethod: 'HOME_DELIVERY', couponCode: 'KAROO20' });
    expect(none.body.coupon.message).toBe('This coupon only applies to items from Karoo Craft Co., and none are in your cart.');
  });
});

describe('cart options (A2)', () => {
  it('shows the real price and the choices for a line that needs an option, and lets the shopper change it', async () => {
    const throwProduct = await prisma.product.findUniqueOrThrow({ where: { slug: 'waffle-organic-cotton-throw' }, include: { variants: true } });
    const customer = await prisma.customer.findFirstOrThrow({ where: { user: { email: ACCOUNTS.customer } } });
    await api().delete(`${P}/cart`).set(bearer(tokens.customer)).expect(200);
    const cart = await prisma.cart.upsert({ where: { customerId: customer.id }, update: {}, create: { customerId: customer.id } });
    const line = await prisma.cartItem.create({ data: { cartId: cart.id, productId: throwProduct.id, variantId: null, quantity: 2 } });

    const view = await api().get(`${P}/cart`).set(bearer(tokens.customer));
    const item = view.body.items[0];
    expect(item.needsOption).toBe(true);
    expect(item.problem).toMatch(/Choose an option for “Waffle Organic Cotton Throw” before you check out/);
    expect(item.unitPrice).toBeGreaterThan(0);
    expect(item.estimate).toBe(item.unitPrice * 2);
    expect(item.optionChoices.length).toBe(throwProduct.variants.length);
    expect(view.body.canCheckout).toBe(false);
    const blocked = await api().post(`${P}/checkout`).set(bearer(tokens.customer)).send({ deliveryMethod: 'HOME_DELIVERY', addressId: address, acceptTerms: true });
    expect(blocked.status).toBe(409);

    const changed = await api().patch(`${P}/cart/items/${line.id}`).set(bearer(tokens.customer)).send({ variantId: throwProduct.variants[0].id });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.items[0].needsOption).toBe(false);
    expect(changed.body.items[0].variantId).toBe(throwProduct.variants[0].id);
    expect(changed.body.canCheckout).toBe(true);
    const bad = await api().patch(`${P}/cart/items/${line.id}`).set(bearer(tokens.customer)).send({ variantId: '11111111-1111-4111-8111-111111111111' });
    expect(bad.status).toBe(422);
    await api().delete(`${P}/cart`).set(bearer(tokens.customer)).expect(200);
  });

  it('a guest cart preview says which lines need an option', async () => {
    const res = await api().post(`${P}/cart/preview`).send({ items: [{ productId: 'waffle-organic-cotton-throw', quantity: 1 }] });
    expect(res.body.items[0].needsOption).toBe(true);
    expect(res.body.items[0].optionChoices.length).toBeGreaterThan(1);
  });
});

describe('ratings come from real reviews (A8, A17)', () => {
  it('a product and a vendor with no reviews show no rating', async () => {
    const product = await api().get(`${P}/products/hardwood-garden-trowel`);
    expect(product.body.reviewCount).toBe(0);
    expect(product.body.rating).toBe(0);
    const reviews = await api().get(`${P}/products/hardwood-garden-trowel/reviews`);
    expect(reviews.body.summary).toMatchObject({ rating: null, reviewCount: 0 });
    const vendors = await api().get(`${P}/vendors`);
    for (const v of vendors.body.items) {
      expect(v.reviewCount).toBe(0);
      expect(v.rating).toBeNull();
    }
    expect(await prisma.product.count({ where: { reviewCount: { gt: 0 } } })).toBe(0);
  });

  it('after a published review the product, the bars and the vendor agree', async () => {
    const orderNumber = await placePaidOrder(tokens.customer, address, [{ slug: 'rooibos-linen-tea-towels-3', quantity: 1 }]);
    const sub = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber } }, include: { items: true } });
    await prisma.vendorOrder.update({ where: { id: sub.id }, data: { status: 'DELIVERED' } });
    const review = await api().post(`${P}/account/reviews`).set(bearer(tokens.customer)).send({ orderItemId: sub.items[0].id, rating: 4, title: 'Nice', body: 'Good towels, would buy again.' });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    await api().patch(`${P}/admin/reviews/${review.body.id}`).set(bearer(tokens.marketplace)).send({ status: 'PUBLISHED' }).expect(200);
    const product = await api().get(`${P}/products/rooibos-linen-tea-towels-3`);
    expect(product.body.rating).toBe(4);
    expect(product.body.reviewCount).toBe(1);
    const reviews = await api().get(`${P}/products/rooibos-linen-tea-towels-3/reviews`);
    expect(reviews.body.summary).toMatchObject({ rating: 4, reviewCount: 1 });
    expect(reviews.body.summary.distribution['4']).toBe(1);
    expect(reviews.body.items).toHaveLength(1);
    const vendors = await api().get(`${P}/vendors`);
    expect(vendors.body.items.find((v: { id: string }) => v.id === 'karoo-craft-co')).toMatchObject({ rating: 4, reviewCount: 1 });
    // Rejecting it takes the rating away again.
    await api().patch(`${P}/admin/reviews/${review.body.id}`).set(bearer(tokens.marketplace)).send({ status: 'REJECTED', note: 'Test' }).expect(200);
    expect((await api().get(`${P}/products/rooibos-linen-tea-towels-3`)).body.reviewCount).toBe(0);
  });
});

describe('reports count parcels and orders (A9) and cancelled parcels are worth nothing (A10)', () => {
  let orderNumber = '';
  it('one order with three parcels is 1 order and 3 parcels, in JSON and CSV', async () => {
    orderNumber = await placePaidOrder(tokens.customer, address, [
      { slug: 'fluted-stoneware-vase', quantity: 1 }, { slug: 'rooibos-linen-tea-towels-3', quantity: 1 }, { slug: 'mop-and-bucket-set', quantity: 1 },
    ]);
    const today = toSaLocalInput(new Date()).slice(0, 10);
    const report = await salesReport(salesQuery.parse({ from: today, to: today, groupBy: 'status' }));
    const mine = await prisma.vendorOrder.count({ where: { order: { orderNumber } } });
    expect(mine).toBe(3);
    const sum = report.rows.reduce((n, r) => n + r.parcels, 0);
    expect(report.totals.parcels).toBe(sum);
    expect(report.totals.orders).toBeLessThanOrEqual(report.totals.parcels);
    expect(report.totals.parcels).toBeGreaterThanOrEqual(3);
    const csv = salesCsv(report);
    expect(csv.split('\r\n')[0]).toBe('Group,Orders,Parcels,Units,Gross sales,Discounts,Net sales,VAT included,Commission,Vendor earnings');
    const http = await api().get(`${P}/admin/reports/sales`).query({ from: today, to: today, groupBy: 'day' }).set(bearer(tokens.marketplace));
    expect(http.status, JSON.stringify(http.body)).toBe(200);
    expect(http.body.totals.parcels).toBeGreaterThanOrEqual(3);
    expect(http.body.totals.orders).toBeLessThan(http.body.totals.parcels);
  });

  it('a cancelled parcel shows R0.00 and the refunded amount to the vendor and the admin', async () => {
    const karoo = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber }, vendor: { slug: 'karoo-craft-co' } } });
    await api().post(`${P}/account/orders/${orderNumber}/cancel`).set(bearer(tokens.customer)).send({ reason: 'Changed my mind', parcels: [karoo.subOrderNumber] }).expect(200);
    const view = await api().get(`${P}/vendor/orders/${karoo.id}`).set(bearer(tokens.karoo));
    expect(view.body.status).toBe('CANCELLED');
    expect(view.body.money).toMatchObject({ customerPaid: 0, commission: 0, vendorAmount: 0, vatIncluded: 0, refunded: Number(karoo.total), originalCustomerPaid: Number(karoo.total) });
    const admin = await api().get(`${P}/admin/orders/${orderNumber}`).set(bearer(tokens.marketplace));
    const adminSub = admin.body.subOrders.find((s: { id: string }) => s.id === karoo.id);
    expect(adminSub.money.customerPaid).toBe(0);
    expect(adminSub.money.refunded).toBe(Number(karoo.total));
  });

  it('a part-cancelled parcel counts only the remaining items', async () => {
    const on = await placePaidOrder(tokens.customer, address, [{ slug: 'rooibos-linen-tea-towels-3', quantity: 2 }]);
    const sub = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber: on } }, include: { items: true } });
    await api().post(`${P}/vendor/orders/${sub.id}/items/${sub.items[0].id}/cancel`).set(bearer(tokens.karoo)).send({ reason: 'Out of stock', quantity: 1 }).expect(200);
    const view = await api().get(`${P}/vendor/orders/${sub.id}`).set(bearer(tokens.karoo));
    const fresh = await prisma.vendorOrder.findUniqueOrThrow({ where: { id: sub.id }, include: { items: true } });
    const live = liveParcelMoney(fresh);
    expect(view.body.money.customerPaid).toBe(live.customerPaid);
    expect(view.body.money.customerPaid).toBeLessThan(Number(sub.total));
    expect(view.body.money.customerPaid).toBeGreaterThan(0);
    expect(view.body.money.refunded).toBeGreaterThan(0);
    expect(view.body.money.refunded + view.body.money.customerPaid).toBeCloseTo(Number(sub.total), 2);
  });
});

describe('customer order groups (A7)', () => {
  it('an order waiting for the vendor is active, and the counts match the tabs', async () => {
    const on = await placePaidOrder(tokens.customer, address, [{ slug: 'fluted-stoneware-vase', quantity: 1 }]);
    const list = await api().get(`${P}/account/orders`).query({ group: 'active' }).set(bearer(tokens.customer));
    expect(list.status).toBe(200);
    expect(list.body.items.some((o: { orderNumber: string; status: string }) => o.orderNumber === on && o.status === 'AWAITING_VENDOR_PROCESSING')).toBe(true);
    const counts = list.body.counts;
    expect(counts.active).toBeGreaterThanOrEqual(1);
    expect(counts.active + counts.awaitingPayment + counts.delivered + counts.cancelled).toBe(counts.all);
    for (const g of ['awaiting_payment', 'delivered', 'cancelled'] as const) {
      const r = await api().get(`${P}/account/orders`).query({ group: g }).set(bearer(tokens.customer));
      expect(r.body.total).toBe(counts[g === 'awaiting_payment' ? 'awaitingPayment' : g]);
    }
  });
});

describe('admin dashboard (A14)', () => {
  it('each role only gets the sections it may see, with real sales figures', async () => {
    const mkt = await api().get(`${P}/admin/dashboard`).set(bearer(tokens.marketplace));
    expect(mkt.status).toBe(200);
    expect(mkt.body.sections).toEqual(expect.arrayContaining(['vendors', 'products', 'sales', 'payments']));
    expect(mkt.body.sales.last30Days.netSales).toBeGreaterThan(0);
    const fin = await api().get(`${P}/admin/dashboard`).set(bearer(tokens.finance));
    expect(fin.status).toBe(200);
    expect(fin.body.sections).toEqual(expect.arrayContaining(['sales', 'payments']));
    for (const hidden of ['products', 'customers', 'staff', 'recentActivity', 'openTickets', 'reviewsWaiting']) expect(fin.body[hidden], hidden).toBeUndefined();
    const finProducts = await api().get(`${P}/admin/products`).set(bearer(tokens.finance));
    expect(finProducts.status).toBe(403);
  });
});

describe('coupon and promotion dates (A15)', () => {
  it('reads form times as South African time', () => {
    expect(parseSaDateTime('2026-12-19T00:00')?.toISOString()).toBe('2026-12-18T22:00:00.000Z');
    expect(parseSaDateTime('2026-12-19')?.toISOString()).toBe('2026-12-18T22:00:00.000Z');
    expect(parseSaDateTime('2026-12-19T10:30:00+02:00')?.toISOString()).toBe('2026-12-19T08:30:00.000Z');
    expect(parseSaDateTime('2026-12-19T08:30:00Z')?.toISOString()).toBe('2026-12-19T08:30:00.000Z');
    expect(parseSaDateTime('not a date')).toBeNull();
    expect(toSaLocalInput(new Date('2026-12-18T22:00:00.000Z'))).toBe('2026-12-19T00:00');
  });

  it('saving a coupon does not move its dates, and a switched-off coupon can be switched on', async () => {
    const body = { code: 'DATES1', type: 'FIXED', value: 20, minSpend: 0, startsAt: '2026-12-19T00:00', endsAt: '2027-01-31T23:59', perCustomerLimit: 1, fundedBy: 'MARTIFY', active: true };
    const created = await api().post(`${P}/admin/coupons`).set(bearer(tokens.marketplace)).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.startsAt).toBe('2026-12-18T22:00:00.000Z');
    // The form sends back what the list gave it, as a South African time string.
    for (let i = 0; i < 3; i++) {
      const again = await api().put(`${P}/admin/coupons/${created.body.id}`).set(bearer(tokens.marketplace)).send({ ...body, startsAt: toSaLocalInput(new Date(created.body.startsAt)), endsAt: toSaLocalInput(new Date(created.body.endsAt)) });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body.startsAt).toBe(created.body.startsAt);
      expect(again.body.endsAt).toBe(created.body.endsAt);
    }
    await api().delete(`${P}/admin/coupons/${created.body.id}`).set(bearer(tokens.marketplace)).expect(204);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: created.body.id } })).active).toBe(false);
    const on = await api().post(`${P}/admin/coupons/${created.body.id}/activate`).set(bearer(tokens.marketplace));
    expect(on.status).toBe(200);
    expect(on.body.active).toBe(true);
  });

  it('saving a promotion keeps its dates, and a switched-off promotion can be switched on', async () => {
    const product = await prisma.product.findUniqueOrThrow({ where: { slug: 'packing-tape-6-rolls' } });
    const body = { type: 'SPECIAL_OFFER', title: 'Dates test', startsAt: '2026-12-19T08:00', endsAt: '2026-12-25T18:00', active: true, items: [{ productId: product.id, promoPrice: Math.round(Number(product.price) * 0.9) }] };
    const created = await api().post(`${P}/admin/promotions`).set(bearer(tokens.marketplace)).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const again = await api().put(`${P}/admin/promotions/${created.body.id}`).set(bearer(tokens.marketplace)).send({ ...body, startsAt: toSaLocalInput(new Date(created.body.startsAt)), endsAt: toSaLocalInput(new Date(created.body.endsAt)) });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.startsAt).toBe(created.body.startsAt);
    expect(again.body.endsAt).toBe(created.body.endsAt);
    await api().delete(`${P}/admin/promotions/${created.body.id}`).set(bearer(tokens.marketplace)).expect(204);
    const on = await api().post(`${P}/admin/promotions/${created.body.id}/activate`).set(bearer(tokens.marketplace));
    expect(on.status).toBe(200);
    expect(on.body.active).toBe(true);
  });
});

describe('registration shows the number that was typed (A11)', () => {
  it('stores and returns the mobile number entered, and sends the code to it', async () => {
    const reg = await api().post(`${P}/auth/register`).send({ firstName: 'Mo', lastName: 'Bile', email: 'mobile.typed@example.test', mobile: '083 111 2222', password: 'Secret123', acceptTerms: true });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    expect(reg.body.user.mobile).toBe('+27831112222');
    const me = await api().get(`${P}/auth/me`).set(bearer(reg.body.token));
    expect(me.body.user.mobile).toBe('+27831112222');
    const code = lastCode('mobile.typed@example.test');
    await api().post(`${P}/auth/otp/verify`).set(bearer(reg.body.token)).send({ channel: 'email', code }).expect(200);
    const sent = await api().post(`${P}/auth/otp/send`).set(bearer(reg.body.token)).send({ channel: 'mobile' });
    expect(sent.body.sentTo).toBe('+27831112222');
    // A user who typed no mobile number never sees one.
    const none = await api().post(`${P}/auth/register`).send({ firstName: 'No', lastName: 'Mobile', email: 'no.mobile@example.test', password: 'Secret123', acceptTerms: true });
    expect(none.body.user.mobile).toBeNull();
  });
});

describe('no notification went out with an empty variable (A13)', () => {
  it('after all the flows above', () => {
    expect(notifyProblems).toEqual([]);
  });
});
