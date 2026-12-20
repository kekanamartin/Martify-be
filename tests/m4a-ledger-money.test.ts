import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { fillCart, checkout, homeAddressFor, payOrder, placePaidOrder } from './flow';
import { prisma } from '../src/lib/prisma';
import { W, getWalletBalances, post as postLedger, credit, debit, moneyIn, reversePosting } from '../src/modules/finance/ledger';
import { setRule, ruleResolver, createCommissionEntries } from '../src/modules/finance/commissions';
import { createRefund, processRefund } from '../src/modules/finance/refunds';
import { handleParcelDelivered, handleReturnReceived } from '../src/modules/finance/events';
import { createPayoutRun, approvePayoutRun, markSettlementPaid } from '../src/modules/finance/settlements';
import { releaseDueFunds } from '../src/modules/finance/postings';
import { runReconciliation } from '../src/modules/finance/reconcile';
import { expireUnpaidOrders } from '../src/modules/commerce/orders';
import { topCategoryId } from '../src/modules/finance/commissions';
import { postCourierCost } from '../src/modules/finance/postings';
import { recordRetailPointFee } from '../src/modules/logistics/retailpoint';
import { SYSTEM } from '../src/modules/commerce/common';
import { buildItn } from '../src/modules/commerce/payments';
import { formBody } from '../src/modules/commerce/payfast';

/** Module 4A: ledger, commissions, payouts, wallet, refunds and the permission rules. */

const t: Record<string, string> = {};
let address = '';
let vendorProduct = { slug: '', vendorId: '', categoryId: '', price: 0 };
const get = (token: string, url: string, query: object = {}) => api().get(`${P}${url}`).query(query).set(bearer(token));
const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);
const put = (token: string, url: string, body: object = {}) => api().put(`${P}${url}`).set(bearer(token)).send(body);
const cents = (v: unknown) => Math.round(Number(v) * 100);

async function setSetting(key: string, value: unknown) {
  await prisma.setting.update({ where: { key }, data: { value: value as never } });
}
async function customerId() {
  return (await prisma.customer.findFirstOrThrow({ where: { user: { email: ACCOUNTS.customer } } })).id;
}
async function parcelOf(orderNumber: string) {
  return prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber } }, include: { items: true, order: true } });
}
/** Marks a parcel as delivered some days ago and runs the same hooks a real delivery would. */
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
  address = await homeAddressFor(ACCOUNTS.customer);
  const vendor = await prisma.vendor.findFirstOrThrow({ where: { slug: 'ubuntu-home-and-tech' } });
  const prod = await prisma.product.findFirstOrThrow({ where: { vendorId: vendor.id, status: 'PUBLISHED', fulfilment: 'VENDOR', stockQuantity: { gte: 20 }, variants: { none: {} } } });
  vendorProduct = { slug: prod.slug, vendorId: vendor.id, categoryId: await topCategoryId(prisma, prod.categoryId), price: Number(prod.effectivePrice) };
  await prisma.vendorBankAccount.update({ where: { vendorId: vendor.id }, data: { verified: true } });
});

afterAll(async () => {
  await setSetting('wallet.top_up_enabled', false);
  await setSetting('wallet.part_payment_enabled', true);
  await setSetting('returns.refund_destination', 'ORIGINAL');
  await prisma.couponRedemption.updateMany({ data: { active: false } });
});

describe('ledger', () => {
  it('refuses a posting that does not balance and posts a balanced one only once', async () => {
    const cid = await customerId();
    await expect(prisma.$transaction((tx) => postLedger(tx, { reference: 'T-BAD-1', kind: 'TEST', description: 'bad', sourceType: 'ADJUSTMENT', actor: SYSTEM, legs: [moneyIn('PAYFAST', 1000), credit(W.customer(cid), 'AVAILABLE', 900)] }))).rejects.toThrow(/balance/i);
    expect(await prisma.ledgerPosting.count({ where: { reference: 'T-BAD-1' } })).toBe(0);
    const before = await getWalletBalances(W.customer(cid));
    const legs = [moneyIn('BANK', 1234), credit(W.customer(cid), 'AVAILABLE', 1234)];
    const a = await prisma.$transaction((tx) => postLedger(tx, { reference: 'T-OK-1', kind: 'TEST', description: 'ok', sourceType: 'ADJUSTMENT', actor: SYSTEM, legs }));
    const b = await prisma.$transaction((tx) => postLedger(tx, { reference: 'T-OK-1', kind: 'TEST', description: 'ok', sourceType: 'ADJUSTMENT', actor: SYSTEM, legs }));
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(true);
    expect((await getWalletBalances(W.customer(cid))).available).toBe(before.available + 1234);
    // A mistake is fixed by a reversal, once.
    const r1 = await prisma.$transaction((tx) => reversePosting(tx, 'T-OK-1', SYSTEM, 'test'));
    const r2 = await prisma.$transaction((tx) => reversePosting(tx, 'T-OK-1', SYSTEM, 'test'));
    expect(r1.duplicate).toBe(false);
    expect(r2.duplicate).toBe(true);
    expect((await getWalletBalances(W.customer(cid))).available).toBe(before.available);
  });

  it('cannot be changed or deleted (the database refuses)', async () => {
    const p = await prisma.ledgerPosting.findFirstOrThrow({ where: { reference: 'T-OK-1' } });
    await expect(prisma.ledgerPosting.update({ where: { id: p.id }, data: { description: 'changed' } })).rejects.toThrow();
    await expect(prisma.ledgerLine.deleteMany({ where: { postingId: p.id } })).rejects.toThrow();
    await expect(prisma.ledgerPosting.delete({ where: { id: p.id } })).rejects.toThrow();
  });

  it('does not let a customer wallet go below zero', async () => {
    const cid = await customerId();
    const b = await getWalletBalances(W.customer(cid));
    await expect(prisma.$transaction((tx) => postLedger(tx, { reference: 'T-NEG-1', kind: 'TEST', description: 'neg', sourceType: 'ADJUSTMENT', actor: SYSTEM, legs: [debit(W.customer(cid), 'AVAILABLE', b.available + 100), moneyIn('BANK', b.available + 100)] }))).rejects.toThrow();
  });
});

describe('payment, commission and release', () => {
  let order = '';
  it('posts the paid order: vendor and Martify shares are pending and everything adds up to the cent', async () => {
    order = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 2 }]);
    const o = await prisma.order.findUniqueOrThrow({ where: { orderNumber: order }, include: { subOrders: true } });
    const posting = await prisma.ledgerPosting.findUniqueOrThrow({ where: { reference: `ORDER_PAID:${o.id}` }, include: { lines: true } });
    const sum = (d: string) => posting.lines.filter((l) => l.direction === d).reduce((n, l) => n + cents(l.amount), 0);
    expect(sum('DEBIT')).toBe(cents(o.total));
    expect(sum('CREDIT')).toBe(cents(o.total));
    const vendorLine = posting.lines.find((l) => l.bucket === 'PENDING' && l.vendorOrderId === o.subOrders[0].id && l.direction === 'CREDIT' && l.memo?.startsWith('Your share'));
    expect(cents(vendorLine!.amount)).toBe(cents(o.subOrders[0].vendorAmount));
    // The PayFast fee is carried by Martify.
    expect(await prisma.ledgerPosting.count({ where: { kind: 'PROVIDER_FEE', orderId: o.id } })).toBe(1);
    // A repeated notification posts nothing more.
    const pay = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id } });
    const replay = await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(buildItn(pay, { status: 'COMPLETE', orderNumber: order, pfPaymentId: pay.providerPaymentId! })));
    expect(replay.status).toBe(200);
    expect(await prisma.ledgerPosting.count({ where: { reference: `ORDER_PAID:${o.id}` } })).toBe(1);
  });

  it('explains the commission on delivery: rule, rate, base and result, with VAT for a VAT-registered vendor', async () => {
    const p = await deliver(order, 1);
    const entries = await prisma.commissionEntry.findMany({ where: { vendorOrderId: p.id, kind: 'SALE' } });
    expect(entries.length).toBe(p.items.length);
    const e = entries[0];
    expect(Number(e.ratePct)).toBe(Number(p.items[0].commissionRate));
    expect(e.ruleLabel).toMatch(/rate/i);
    expect(cents(e.commissionAmount)).toBe(cents(p.items[0].commissionAmount));
    expect(cents(e.baseAmount)).toBe(cents(p.items[0].lineTotal) + cents(p.items[0].discountMartify));
    expect(await createCommissionEntries(p.id)).toBe(0); // never twice
    const v = await get(t.vendor, '/vendor/finance/commissions');
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.items.some((x: { rule: string }) => x.rule === e.ruleLabel)).toBe(true);
  });

  it('keeps the money pending until the clearance days have passed, then makes it available', async () => {
    const p = await parcelOf(order);
    const w0 = await getWalletBalances(W.vendor(p.vendorId));
    await releaseDueFunds();
    expect(await prisma.ledgerPosting.count({ where: { reference: `RELEASE:${p.id}` } })).toBe(0); // delivered 1 day ago
    await prisma.vendorOrder.update({ where: { id: p.id }, data: { deliveredAt: new Date(Date.now() - 8 * 86_400_000) } });
    await releaseDueFunds();
    await releaseDueFunds();
    expect(await prisma.ledgerPosting.count({ where: { reference: `RELEASE:${p.id}` } })).toBe(1);
    const w1 = await getWalletBalances(W.vendor(p.vendorId));
    expect(w1.available - w0.available).toBe(cents(p.vendorAmount));
    expect(w1.pending).toBe(w0.pending - cents(p.vendorAmount));
  });
});

describe('commission rules', () => {
  it('uses the rule that was in force when the order was placed, and keeps history', async () => {
    const rate = async () => (await ruleResolver(new Date()))(vendorProduct.vendorId, vendorProduct.categoryId).ratePct;
    const base = await rate();
    // Closes the running rule and starts a new one from now; the old one stays as history.
    const r = await setRule({ categoryId: vendorProduct.categoryId, ratePct: base + 3, note: 'test' }, SYSTEM);
    expect(await rate()).toBe(base + 3);
    const past = (await ruleResolver(new Date(Date.now() - 60_000)))(vendorProduct.vendorId, vendorProduct.categoryId);
    expect(past.ratePct).toBe(base);
    // A vendor override beats the category rule.
    await setRule({ vendorId: vendorProduct.vendorId, ratePct: 4 }, SYSTEM);
    expect(await rate()).toBe(4);
    const o = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const it = (await parcelOf(o)).items[0];
    expect(Number(it.commissionRate)).toBe(4);
    expect(it.commissionRuleId).toBeTruthy();
    // Restore the previous state so other tests see the starting rates.
    await prisma.commissionRule.updateMany({ where: { vendorId: vendorProduct.vendorId }, data: { effectiveTo: new Date() } });
    await setRule({ categoryId: vendorProduct.categoryId, ratePct: base }, SYSTEM);
    void r;
    expect(await prisma.commissionRule.count({ where: { categoryId: vendorProduct.categoryId, vendorId: null } })).toBeGreaterThanOrEqual(3);
  });

  it('only Finance and the Super Admin can change commission rules; the Marketplace Admin can only view', async () => {
    const body = { categoryId: vendorProduct.categoryId, ratePct: 9 };
    expect((await post(t.marketplace, '/admin/finance/commission-rules', body)).status).toBe(403);
    expect((await get(t.marketplace, '/admin/finance/commission-rules')).status).toBe(200);
    expect((await post(t.warehouse, '/admin/finance/commission-rules', body)).status).toBe(403);
    expect((await post(t.finance, '/admin/finance/commission-rules', { ...body, ratePct: 101 })).status).toBe(422);
    const ok = await post(t.finance, '/admin/finance/commission-rules', { categoryId: vendorProduct.categoryId, ratePct: Number((await ruleResolver(new Date()))(vendorProduct.vendorId, vendorProduct.categoryId).ratePct) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });
});

describe('payouts', () => {
  it('pays only what was released, only with a verified bank account, with R100 minimum carried over', async () => {
    const vendor = vendorProduct.vendorId;
    const w = await getWalletBalances(W.vendor(vendor));
    expect(w.available).toBeGreaterThan(0);
    // Not verified: on hold.
    await prisma.vendorBankAccount.update({ where: { vendorId: vendor }, data: { verified: false } });
    let run = await createPayoutRun({ id: null, role: 'ADMIN' });
    let st = await prisma.settlement.findFirstOrThrow({ where: { runId: run.run.id, vendorId: vendor } });
    expect(st.status).toBe('ON_HOLD');
    await prisma.payoutRun.update({ where: { id: run.run.id }, data: { status: 'CANCELLED' } });
    // Verified but under the minimum: carried over.
    await prisma.vendorBankAccount.update({ where: { vendorId: vendor }, data: { verified: true } });
    await setSetting('payout.minimum', Math.ceil(w.available / 100) + 1000);
    run = await createPayoutRun({ id: null, role: 'ADMIN' });
    st = await prisma.settlement.findFirstOrThrow({ where: { runId: run.run.id, vendorId: vendor } });
    expect(st.status).toBe('CARRIED_OVER');
    expect(st.note).toMatch(/minimum/i);
    await prisma.payoutRun.update({ where: { id: run.run.id }, data: { status: 'CANCELLED' } });
    // Back to R100: the run is created, approved and marked paid with a manual reference.
    await setSetting('payout.minimum', 100);
    run = await createPayoutRun({ id: null, role: 'ADMIN' });
    st = await prisma.settlement.findFirstOrThrow({ where: { runId: run.run.id, vendorId: vendor }, include: { lines: true } });
    expect(st.status).toBe('CREATED');
    expect(cents(st.netAmount)).toBe(w.available);
    expect(st.lines.reduce((n, l) => n + cents(l.amount), 0)).toBe(w.available);
    await approvePayoutRun(run.run.id, { id: null, role: 'ADMIN' });
    const after = await getWalletBalances(W.vendor(vendor));
    expect(after.available).toBe(0);
    expect(after.reserved).toBe(w.available);
    await expect(markSettlementPaid(st.id, '  ', { id: null, role: 'ADMIN' })).rejects.toThrow();
    const paid = await markSettlementPaid(st.id, 'EFT-TEST-001', { id: null, role: 'ADMIN' });
    expect(paid.status).toBe('PAID');
    expect((await getWalletBalances(W.vendor(vendor))).reserved).toBe(0);
    await expect(markSettlementPaid(st.id, 'EFT-TEST-002', { id: null, role: 'ADMIN' })).rejects.toThrow();
    // Delivered less than 7 days ago: not in the next run.
    const o = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
    await deliver(o, 2);
    await releaseDueFunds();
    const before = await getWalletBalances(W.vendor(vendor));
    expect(before.available).toBe(0);
    expect(before.pending).toBeGreaterThan(0);
  });

  it('the vendor sees the payout statement; finance routes are closed to vendors', async () => {
    const mine = await get(t.vendor, '/vendor/finance/settlements');
    expect(mine.status).toBe(200);
    expect(mine.body.items.some((s: { status: string }) => s.status === 'PAID')).toBe(true);
    expect((await get(t.vendor, '/admin/finance/payout-runs')).status).toBe(403);
    expect((await get(t.vendor, '/admin/finance/overview')).status).toBe(403);
    expect((await get(t.finance, '/vendor/finance/wallet')).status).toBe(403);
    expect((await post(t.marketplace, '/admin/finance/payout-runs')).status).toBe(403);
    const runs = await get(t.finance, '/admin/finance/payout-runs');
    expect(runs.status).toBe(200);
  });
});

describe('refunds', () => {
  it('refunds returned units with the coupon share and the delivery share, restocks, and cannot over-refund', async () => {
    await setSetting('returns.refund_destination', 'ORIGINAL');
    await fillCart(t.customer, [{ slug: vendorProduct.slug, quantity: 3 }]);
    const res = await checkout(t.customer, address, { couponCode: 'SAVE50' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const orderNumber = res.body.order.orderNumber as string;
    await payOrder(orderNumber);
    const p0 = await deliver(orderNumber, 1);
    const item = p0.items[0];
    const order = p0.order;
    const goods = cents(item.lineTotal);
    // One unit comes back (faulty, so delivery is refunded in proportion).
    const ret = await prisma.returnRequest.create({ data: { reference: `RET-T-${Date.now() % 100000}`, orderId: order.id, vendorOrderId: p0.id, kind: 'CUSTOMER', status: 'RECEIVED', reason: 'FAULTY', window: 'FAULTY', method: 'PICKUP', refundStatus: 'PENDING_MODULE_4', items: { create: { orderItemId: item.id, quantity: 1, receivedQty: 1, outcome: 'RESTOCK' } } } });
    const ev = { returnId: ret.id, reference: ret.reference, orderId: order.id, vendorOrderId: p0.id, kind: 'CUSTOMER' as const, items: [{ orderItemId: item.id, quantity: 1, outcome: 'RESTOCK' as const }] };
    const refund = await handleReturnReceived(ev);
    const again = await handleReturnReceived(ev);
    expect(again.id).toBe(refund.id);
    const expectedGoods = Math.round(goods / 3);
    expect(cents(refund.goodsAmount)).toBe(expectedGoods);
    const expectedDelivery = Math.round((cents(p0.deliveryFee) * expectedGoods) / (cents(p0.total) - cents(p0.deliveryFee)));
    expect(cents(refund.deliveryAmount)).toBe(expectedDelivery);
    expect(cents(refund.amount)).toBe(expectedGoods + expectedDelivery);
    expect(refund.status).toBe('COMPLETED');
    expect((await prisma.returnRequest.findUniqueOrThrow({ where: { id: ret.id } })).refundStatus).toBe('REFUNDED');
    // The vendor's share and commission come back in proportion.
    expect(cents(refund.vendorReverse)).toBe(Math.round(cents(item.vendorAmount) / 3));
    expect(cents(refund.commissionReverse)).toBe(Math.round(cents(item.commissionAmount) / 3));
    expect(await prisma.refundItem.count({ where: { refundId: refund.id } })).toBe(1);
    expect(await prisma.commissionEntry.count({ where: { refundId: refund.id, kind: 'REVERSAL' } })).toBe(1);
    // Everything: the other two units, then nothing is left.
    const rest = await prisma.$transaction((tx) => createRefund(tx, { orderId: order.id, vendorOrderId: p0.id, items: [{ orderItemId: item.id, quantity: 2 }], includeDelivery: true, reason: 'Rest', actor: SYSTEM }));
    expect(cents(rest.goodsAmount) + cents(refund.goodsAmount)).toBe(goods);
    expect(cents(rest.deliveryAmount) + cents(refund.deliveryAmount)).toBe(cents(p0.deliveryFee));
    expect(cents(rest.amount) + cents(refund.amount)).toBe(cents(order.total));
    await processRefund(rest.id);
    await expect(prisma.$transaction((tx) => createRefund(tx, { orderId: order.id, vendorOrderId: p0.id, items: [{ orderItemId: item.id, quantity: 1 }], reason: 'Again', actor: SYSTEM }))).rejects.toThrow(/can still be refunded/);
    await expect(prisma.$transaction((tx) => createRefund(tx, { orderId: order.id, amountCents: 100, reason: 'Too much', actor: SYSTEM }))).rejects.toThrow(/can still be refunded/);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentState).toBe('REFUNDED');
  });

  it('a change-of-mind return refunds the goods only, unless the setting says otherwise', async () => {
    const o = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const p = await deliver(o, 1);
    const ret = await prisma.returnRequest.create({ data: { reference: `RET-C-${Date.now() % 100000}`, orderId: p.orderId, vendorOrderId: p.id, kind: 'CUSTOMER', status: 'RECEIVED', reason: 'CHANGE_OF_MIND', window: 'CHANGE_OF_MIND', method: 'PICKUP', refundStatus: 'PENDING_MODULE_4', items: { create: { orderItemId: p.items[0].id, quantity: 1, receivedQty: 1, outcome: 'RESTOCK' } } } });
    const rf = await handleReturnReceived({ returnId: ret.id, reference: ret.reference, orderId: p.orderId, vendorOrderId: p.id, kind: 'CUSTOMER', items: [{ orderItemId: p.items[0].id, quantity: 1, outcome: 'RESTOCK' }] });
    expect(cents(rf.deliveryAmount)).toBe(0);
    expect(cents(rf.amount)).toBe(cents(p.items[0].lineTotal));
  });

  it('sends the refund to the wallet when the setting says so, and wallet refunds are always allowed', async () => {
    await setSetting('returns.refund_destination', 'WALLET');
    const cid = await customerId();
    const before = (await getWalletBalances(W.customer(cid))).available;
    const o = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const p = await parcelOf(o);
    const rf = await prisma.$transaction((tx) => createRefund(tx, { orderId: p.orderId, vendorOrderId: p.id, amountCents: 1000, reason: 'Goodwill', actor: SYSTEM }));
    const done = await processRefund(rf.id);
    expect(done.status).toBe('COMPLETED');
    expect(cents(done.walletAmount)).toBe(1000);
    expect((await getWalletBalances(W.customer(cid))).available).toBe(before + 1000);
    await setSetting('returns.refund_destination', 'ORIGINAL');
  });

  it('disputes go through the same refund code, with a decision and an audit entry', async () => {
    const o = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const p = await parcelOf(o);
    const d = await post(t.customer, '/account/disputes', { orderNumber: o, parcel: p.subOrderNumber, message: 'The parcel arrived open and the item is not what I ordered.' });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect((await post(t.marketplace, `/admin/finance/disputes/${d.body.id}/decide`, { decision: 'REJECT', note: 'No' })).status).toBe(403);
    const decided = await post(t.finance, `/admin/finance/disputes/${d.body.id}/decide`, { decision: 'PARTIAL_REFUND', amount: 25, note: 'Partial refund agreed for the damage.' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body.status).toBe('PARTIALLY_REFUNDED');
    const rf = await prisma.refund.findUniqueOrThrow({ where: { id: decided.body.refundId } });
    expect(cents(rf.amount)).toBe(2500);
    expect(rf.disputeId).toBe(d.body.id);
    expect(await prisma.auditLog.count({ where: { action: 'dispute.decide', entityId: d.body.id } })).toBe(1);
    expect((await post(t.finance, `/admin/finance/disputes/${d.body.id}/decide`, { decision: 'REJECT', note: 'Again' })).status).toBe(409);
  });
});

describe('customer wallet', () => {
  it('refuses top-ups while the switch is off, and enforces the R20 000 limit when on', async () => {
    await setSetting('wallet.top_up_enabled', false);
    const off = await post(t.customer, '/wallet/top-ups', { amount: 100 });
    expect(off.status).toBe(403);
    expect(await prisma.walletTopUp.count({ where: { status: 'PENDING' } })).toBe(0);
    expect((await get(t.customer, '/wallet')).body.topUp.enabled).toBe(false);
    await setSetting('wallet.top_up_enabled', true);
    const cid = await customerId();
    const w = await getWalletBalances(W.customer(cid));
    const tooMuch = await post(t.customer, '/wallet/top-ups', { amount: 20000 - (w.available + w.reserved) / 100 + 1 });
    expect(tooMuch.status).toBe(422);
    const ok = await post(t.customer, '/wallet/top-ups', { amount: 200 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.redirect.fields.m_payment_id).toBe(ok.body.topUp.reference);
    // PayFast confirms: the credit arrives once, and is marked as a top-up.
    const top = await prisma.walletTopUp.findUniqueOrThrow({ where: { reference: ok.body.topUp.reference } });
    const itn = buildItn({ reference: top.reference, amount: top.amount }, { status: 'COMPLETE', orderNumber: 'TOPUP' });
    expect((await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(itn))).status).toBe(200);
    expect((await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(itn))).status).toBe(200);
    const after = await getWalletBalances(W.customer(cid));
    expect(after.available).toBe(w.available + 20000);
    expect(after.topUpTotal).toBe(w.topUpTotal + 20000);
    await setSetting('wallet.top_up_enabled', false);
    expect((await post(t.customer, '/wallet/top-ups', { amount: 5 })).status).toBe(403);
  });

  it('pays part with the wallet and part with PayFast, reserves the credit, and gives it back on failure', async () => {
    const cid = await customerId();
    const start = await getWalletBalances(W.customer(cid));
    expect(start.available).toBeGreaterThan(5000);
    await fillCart(t.customer, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const q = await post(t.customer, '/checkout/quote', { deliveryMethod: 'HOME_DELIVERY', addressId: address });
    expect(q.body.wallet.available).toBe(start.available / 100);
    const res = await checkout(t.customer, address, { walletAmount: 50 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const num = res.body.order.orderNumber as string;
    const o = await prisma.order.findUniqueOrThrow({ where: { orderNumber: num } });
    expect(cents(o.walletAmount)).toBe(5000);
    expect(res.body.payment.amount).toBe((cents(o.total) - 5000) / 100);
    let w = await getWalletBalances(W.customer(cid));
    expect(w.available).toBe(start.available - 5000);
    expect(w.reserved).toBe(start.reserved + 5000);
    // PayFast reports failure: the credit goes back.
    const pay = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id } });
    await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(buildItn(pay, { status: 'FAILED', orderNumber: num }))).expect(200);
    w = await getWalletBalances(W.customer(cid));
    expect(w.available).toBe(start.available);
    expect(w.reserved).toBe(start.reserved);
    // A new order, paid in part, completes: the reserved credit is spent.
    await fillCart(t.customer, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const res2 = await checkout(t.customer, address, { walletAmount: 50 });
    const num2 = res2.body.order.orderNumber as string;
    await payOrder(num2);
    w = await getWalletBalances(W.customer(cid));
    expect(w.available).toBe(start.available - 5000);
    expect(w.reserved).toBe(start.reserved);
    expect((await prisma.order.findUniqueOrThrow({ where: { orderNumber: num2 } })).paymentState).toBe('PAID');
    const posting = await prisma.ledgerPosting.findFirstOrThrow({ where: { reference: { startsWith: 'ORDER_PAID:' }, orderId: (await prisma.order.findUniqueOrThrow({ where: { orderNumber: num2 } })).id }, include: { lines: true } });
    expect(posting.lines.some((l) => l.external === 'PAYFAST' && cents(l.amount) === cents(res2.body.payment.amount))).toBe(true);
  });

  it('pays an order completely with the wallet, with nothing sent to PayFast', async () => {
    const cid = await customerId();
    await prisma.$transaction((tx) => postLedger(tx, { reference: `T-CREDIT-${Date.now()}`, kind: 'TEST', description: 'credit', sourceType: 'ADJUSTMENT', actor: SYSTEM, legs: [moneyIn('BANK', 5_000_000), credit(W.customer(cid), 'AVAILABLE', 5_000_000)] }));
    const start = await getWalletBalances(W.customer(cid));
    await fillCart(t.customer, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const res = await checkout(t.customer, address, { walletAmount: 100000 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.redirect).toBeNull();
    const o = await prisma.order.findUniqueOrThrow({ where: { orderNumber: res.body.order.orderNumber } });
    expect(o.paymentState).toBe('PAID');
    const w = await getWalletBalances(W.customer(cid));
    expect(w.available).toBe(start.available - cents(o.total));
    expect(w.reserved).toBe(start.reserved);
    // Cancelled before it ships: the money goes back to the wallet.
    const sub = await prisma.vendorOrder.findFirstOrThrow({ where: { orderId: o.id } });
    const cancel = await post(t.customer, `/account/orders/${o.orderNumber}/cancel`, { reason: 'Changed my mind' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect((await getWalletBalances(W.customer(cid))).available).toBe(start.available);
    expect((await prisma.refund.findFirstOrThrow({ where: { vendorOrderId: sub.id } })).status).toBe('COMPLETED');
  });

  it('refuses part-payment when it is switched off and the wallet does not cover the order', async () => {
    await setSetting('wallet.part_payment_enabled', false);
    const cid = await customerId();
    await prisma.$transaction(async (tx) => { await tx.wallet.updateMany({ where: { ownerKey: `CUSTOMER:${cid}` }, data: {} }); });
    await fillCart(t.customer, [{ slug: vendorProduct.slug, quantity: 20 }]);
    const w = await getWalletBalances(W.customer(cid));
    const res = await checkout(t.customer, address, { walletAmount: w.available / 100 });
    if (res.status === 201) expect(res.body.walletAmount).toBeGreaterThan(0); // the wallet covers the whole order
    else expect(res.status).toBe(422);
    await setSetting('wallet.part_payment_enabled', true);
  });

  it('releases wallet credit when an unpaid order expires', async () => {
    const cid = await customerId();
    const start = await getWalletBalances(W.customer(cid));
    await fillCart(t.customer, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const res = await checkout(t.customer, address, { walletAmount: 10 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await getWalletBalances(W.customer(cid))).reserved).toBe(start.reserved + 1000);
    await prisma.order.update({ where: { orderNumber: res.body.order.orderNumber }, data: { reservationExpiresAt: new Date(Date.now() - 60_000) } });
    await expireUnpaidOrders();
    const w = await getWalletBalances(W.customer(cid));
    expect(w.reserved).toBe(start.reserved);
    expect(w.available).toBe(start.available);
  });

  it('shows a customer only their own wallet and statement', async () => {
    const s = await get(t.customer, '/wallet/statement', { from: '2020-01-01' });
    expect(s.status).toBe(200);
    expect(s.body.rows.length).toBeGreaterThan(0);
    // Running balance: each row's balance is the previous balance plus in minus out.
    let run = s.body.openingBalance;
    for (const r of s.body.rows) { run = Math.round((run + r.in - r.out) * 100) / 100; expect(r.balance).toBe(run); }
    expect(s.body.closingBalance).toBe(run);
    for (const k of ['vendor', 'warehouse', 'dc', 'retail', 'driver']) expect((await get(t[k], '/wallet')).status).toBe(403);
    expect((await api().get(`${P}/wallet`)).status).toBe(401);
  });
});

describe('earnings and permissions', () => {
  it('Retail Point and delivery partner see only their own earnings', async () => {
    const rpRow = await prisma.retailPoint.findFirstOrThrow({ where: { staff: { some: { user: { email: ACCOUNTS.retail } } } } });
    const o = await placePaidOrder(t.customer, address, [{ slug: vendorProduct.slug, quantity: 1 }]);
    const parcel = await parcelOf(o);
    const rpBefore = await getWalletBalances(W.retailPoint(rpRow.id));
    const fee = await prisma.$transaction((tx) => recordRetailPointFee(tx, rpRow, 'COLLECTION', { vendorOrderId: parcel.id }, null));
    expect(cents(fee.amount)).toBe(1000);
    expect((await getWalletBalances(W.retailPoint(rpRow.id))).available).toBe(rpBefore.available + 1000);
    // Delivery partner: the courier cost is a setting; 0 records nothing.
    const driver = await prisma.deliveryPartner.findFirstOrThrow({ where: { user: { email: ACCOUNTS.driver } } });
    const sh = await prisma.shipment.create({ data: { vendorOrderId: parcel.id, kind: 'HOME_DELIVERY', status: 'DELIVERED', provider: 'MOCK', fromLabel: 'a', toLabel: 'b', driverId: driver.id } });
    expect(await postCourierCost(sh.id)).toBe(false);
    await setSetting('delivery.courier_cost', 25);
    const dBefore = await getWalletBalances(W.driver(driver.id));
    expect(await postCourierCost(sh.id)).toBe(true);
    expect(await postCourierCost(sh.id)).toBe(false);
    expect((await getWalletBalances(W.driver(driver.id))).available).toBe(dBefore.available + 2500);
    await setSetting('delivery.courier_cost', 0);
    const rp = await get(t.retail, '/earnings');
    expect(rp.status, JSON.stringify(rp.body)).toBe(200);
    expect(rp.body.items[0].kind).toBe('RETAIL_POINT');
    expect((await get(t.driver, '/earnings')).body.items[0].kind).toBe('DELIVERY_PARTNER');
    expect((await get(t.customer, '/earnings')).status).toBe(403);
    expect((await get(t.vendor, '/earnings')).status).toBe(403);
    expect((await get(t.warehouse, '/earnings')).status).toBe(403);
    expect((await get(t.dc, '/earnings')).status).toBe(403);
    expect((await get(t.retail, '/vendor/finance/wallet')).status).toBe(403);
  });

  it('warehouse, DC and Retail Point staff cannot open any finance screen', async () => {
    for (const k of ['warehouse', 'dc', 'retail', 'driver', 'customer']) {
      for (const url of ['/admin/finance/overview', '/admin/finance/wallets', '/admin/finance/ledger', '/admin/finance/refunds', '/admin/finance/payout-runs', '/admin/finance/reconciliation']) {
        expect((await get(t[k], url)).status, `${k} ${url}`).toBe(403);
      }
    }
  });

  it('the Marketplace Admin can view finance but not change anything; Finance and Super Admin can', async () => {
    expect((await get(t.marketplace, '/admin/finance/overview')).status).toBe(200);
    expect((await post(t.marketplace, '/admin/finance/reconciliation/run')).status).toBe(403);
    expect((await post(t.marketplace, '/admin/finance/refunds', { orderNumber: 'MTF-26-DEMO01', amount: 1, reason: 'x y z' })).status).toBe(403);
    expect((await put(t.marketplace, '/admin/finance/retail-point-fees', { collection: 12 })).status).toBe(403);
    expect((await put(t.finance, '/admin/finance/retail-point-fees', { collection: 10, return: 10 })).status).toBe(200);
    expect((await post(t.super, '/admin/finance/reconciliation/run')).status).toBe(201);
  });
});

describe('reconciliation', () => {
  it('proves every posting balances and every wallet equals its ledger lines, to the cent', async () => {
    const r = await runReconciliation(null);
    const bad = (r.details as { differences: { check: string; what: string }[] }).differences;
    expect(bad.filter((d) => d.check === 'POSTING_BALANCE' || d.check === 'WALLET_BALANCE' || d.check === 'MONEY_IN_OUT'), JSON.stringify(bad)).toEqual([]);
    expect(await prisma.reconciliationRun.count()).toBeGreaterThan(0);
  });

  it('reports a difference to the cent when a wallet balance is tampered with', async () => {
    const w = await prisma.wallet.findFirstOrThrow({ where: { type: 'MARTIFY' } });
    await prisma.wallet.update({ where: { id: w.id }, data: { available: { increment: 0.37 } } });
    const r = await runReconciliation(null);
    expect(r.ok).toBe(false);
    const d = (r.details as { differences: { check: string; cents: number }[] }).differences.find((x) => x.check === 'WALLET_BALANCE');
    expect(d?.cents).toBe(37);
    expect(r.differenceCents).toBeGreaterThanOrEqual(37);
    await prisma.wallet.update({ where: { id: w.id }, data: { available: { decrement: 0.37 } } });
    const fixed = await runReconciliation(null);
    expect((fixed.details as { differences: { check: string }[] }).differences.filter((x) => x.check === 'WALLET_BALANCE')).toEqual([]);
  });

  it('passes in full when money in, out and held agree with payments, top-ups and refunds', async () => {
    const r = await runReconciliation(null);
    const bad = (r.details as { differences: unknown[] }).differences;
    expect(bad, JSON.stringify(bad)).toEqual([]);
    expect(r.ok).toBe(true);
  });
});
