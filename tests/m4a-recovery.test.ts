import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, login } from './helpers';
import { homeAddressFor, placePaidOrder, fillCart, checkout } from './flow';
import { prisma } from '../src/lib/prisma';
import { W, getWalletBalances } from '../src/modules/finance/ledger';
import { handleParcelDelivered, handleReturnReceived } from '../src/modules/finance/events';
import { createPayoutRun, approvePayoutRun, markSettlementPaid } from '../src/modules/finance/settlements';
import { releaseDueFunds } from '../src/modules/finance/postings';
import { runReconciliation } from '../src/modules/finance/reconcile';
import { recordRetailPointFee } from '../src/modules/logistics/retailpoint';
import { buildItn } from '../src/modules/commerce/payments';
import { formBody } from '../src/modules/commerce/payfast';

/** Module 4A: refunds after a payout (recovery), duplicate payments, Retail Point fee reversal. */

const cents = (v: unknown) => Math.round(Number(v) * 100);
let token = '';
let address = '';
let product = { slug: '', vendorId: '' };
const ADMIN = { id: null, role: 'ADMIN' } as const;

beforeAll(async () => {
  token = await login(ACCOUNTS.customer);
  address = await homeAddressFor(ACCOUNTS.customer);
  const vendor = await prisma.vendor.findFirstOrThrow({ where: { slug: 'karoo-craft-co' } });
  const prod = await prisma.product.findFirstOrThrow({ where: { vendorId: vendor.id, status: 'PUBLISHED', fulfilment: 'VENDOR', stockQuantity: { gte: 20 }, variants: { none: {} } } });
  product = { slug: prod.slug, vendorId: vendor.id };
  await prisma.vendorBankAccount.update({ where: { vendorId: vendor.id }, data: { verified: true } });
});
afterAll(async () => { await prisma.couponRedemption.updateMany({ data: { active: false } }); });

async function deliverOld(orderNumber: string, daysAgo: number) {
  const p = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber } }, include: { items: true, order: true } });
  const at = new Date(Date.now() - daysAgo * 86_400_000);
  await prisma.vendorOrder.update({ where: { id: p.id }, data: { status: 'DELIVERED', deliveredAt: at } });
  await handleParcelDelivered({ vendorOrderId: p.id, orderId: p.orderId, deliveredAt: at });
  return p;
}
const received = (p: Awaited<ReturnType<typeof deliverOld>>, qty: number) => prisma.returnRequest.create({
  data: { reference: `RET-R-${Math.floor(Math.random() * 1e6)}`, orderId: p.orderId, vendorOrderId: p.id, kind: 'CUSTOMER', status: 'RECEIVED', reason: 'FAULTY', window: 'FAULTY', method: 'PICKUP', refundStatus: 'PENDING_MODULE_4', items: { create: { orderItemId: p.items[0].id, quantity: qty, receivedQty: qty, outcome: 'RESTOCK' } } },
});

describe('refund after the vendor was paid', () => {
  it('takes the refund off the vendor’s next payout', async () => {
    // Clear whatever the vendor is owed first, so the numbers below are only this order.
    await releaseDueFunds();
    const clear = await createPayoutRun(ADMIN);
    await approvePayoutRun(clear.run.id, ADMIN);
    for (const s of await prisma.settlement.findMany({ where: { runId: clear.run.id, status: 'APPROVED' } })) await markSettlementPaid(s.id, `CLEAR-${s.reference}`, ADMIN);
    for (const s of await prisma.settlement.findMany({ where: { runId: clear.run.id, status: { in: ['CARRIED_OVER', 'ON_HOLD'] } } })) void s;
    await prisma.payoutRun.updateMany({ where: { status: 'DRAFT' }, data: { status: 'CANCELLED' } });

    const o = await placePaidOrder(token, address, [{ slug: product.slug, quantity: 2 }]);
    const p = await deliverOld(o, 9);
    await releaseDueFunds();
    const owed = await getWalletBalances(W.vendor(product.vendorId));
    expect(owed.available).toBeGreaterThanOrEqual(cents(p.vendorAmount));
    const run1 = await createPayoutRun(ADMIN);
    await approvePayoutRun(run1.run.id, ADMIN);
    for (const s of await prisma.settlement.findMany({ where: { runId: run1.run.id, status: 'APPROVED' } })) await markSettlementPaid(s.id, `EFT-${s.reference}`, ADMIN);
    expect((await getWalletBalances(W.vendor(product.vendorId))).available).toBe(0);

    // One unit comes back after the payout: the vendor's balance goes negative by their share.
    const ret = await received(p, 1);
    const rf = await handleReturnReceived({ returnId: ret.id, reference: ret.reference, orderId: p.orderId, vendorOrderId: p.id, kind: 'CUSTOMER', items: [{ orderItemId: p.items[0].id, quantity: 1, outcome: 'RESTOCK' }] });
    const share = cents(rf.vendorReverse);
    expect(share).toBeGreaterThan(0);
    expect((await getWalletBalances(W.vendor(product.vendorId))).available).toBe(-share);

    // A new sale comes in; the next run pays the new money minus the recovery.
    const o2 = await placePaidOrder(token, address, [{ slug: product.slug, quantity: 3 }]);
    const p2 = await deliverOld(o2, 9);
    await releaseDueFunds();
    const run2 = await createPayoutRun(ADMIN);
    const st = await prisma.settlement.findFirstOrThrow({ where: { runId: run2.run.id, vendorId: product.vendorId }, include: { lines: true } });
    expect(cents(st.netAmount)).toBe(cents(p2.vendorAmount) - share);
    // The refund shows as a positive amount taken off; gross - commission - refunds + other still equals the payout.
    expect(cents(st.refundAmount)).toBeGreaterThan(0);
    expect(cents(st.salesAmount) - cents(st.commissionAmount) - cents(st.refundAmount) + cents(st.otherAmount)).toBe(cents(st.netAmount));
    expect(st.lines.some((l) => l.kind === 'REFUND')).toBe(true);
    await prisma.payoutRun.update({ where: { id: run2.run.id }, data: { status: 'CANCELLED' } });
  });
});

describe('duplicate payment', () => {
  it('is held and refunded, and the books still agree', async () => {
    await fillCart(token, [{ slug: product.slug, quantity: 1 }]);
    const res = await checkout(token, address);
    const num = res.body.order.orderNumber as string;
    const first = await prisma.payment.findFirstOrThrow({ where: { order: { orderNumber: num } } });
    await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(buildItn(first, { status: 'COMPLETE', orderNumber: num }))).expect(200);
    // The customer pays again in another tab.
    const second = await prisma.payment.create({ data: { orderId: first.orderId, mode: 'mock', reference: `PAY-DUP-${Date.now()}`, amount: first.amount } });
    await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(buildItn(second, { status: 'COMPLETE', orderNumber: num }))).expect(200);
    const rf = await prisma.refund.findFirstOrThrow({ where: { paymentId: second.id } });
    expect(rf.status).toBe('COMPLETED');
    expect(rf.destination).toBe('UNALLOCATED');
    expect(await prisma.ledgerPosting.count({ where: { reference: `UNALLOCATED:${second.id}` } })).toBe(1);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: first.orderId } });
    expect(order.paymentState).toBe('PAID'); // the order itself is untouched by refunding the duplicate
    const r = await runReconciliation(null);
    expect((r.details as { differences: unknown[] }).differences).toEqual([]);
  });
});

describe('Retail Point fee on a refunded return', () => {
  it('takes back the share of the collection fee that matches the refund', async () => {
    const rp = await prisma.retailPoint.findFirstOrThrow({ where: { staff: { some: { user: { email: ACCOUNTS.retail } } } } });
    const o = await placePaidOrder(token, address, [{ slug: product.slug, quantity: 2 }]);
    const p = await deliverOld(o, 1);
    await prisma.$transaction((tx) => recordRetailPointFee(tx, rp, 'COLLECTION', { vendorOrderId: p.id }, null));
    const before = await getWalletBalances(W.retailPoint(rp.id));
    const ret = await received(p, 1);
    const rf = await handleReturnReceived({ returnId: ret.id, reference: ret.reference, orderId: p.orderId, vendorOrderId: p.id, kind: 'CUSTOMER', items: [{ orderItemId: p.items[0].id, quantity: 1, outcome: 'RESTOCK' }] });
    expect(rf.status).toBe('COMPLETED');
    const goods = cents(rf.goodsAmount);
    const sub = cents(p.total) - cents(p.deliveryFee);
    const back = Math.round((1000 * goods) / sub);
    expect((await getWalletBalances(W.retailPoint(rp.id))).available).toBe(before.available - back);
    expect(cents((await prisma.retailPointFee.findFirstOrThrow({ where: { vendorOrderId: p.id } })).reversedAmount)).toBe(back);
  });
});
