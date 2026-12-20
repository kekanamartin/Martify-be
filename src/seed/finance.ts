import type { PrismaClient } from '@prisma/client';
import { DEFAULT_CATEGORY_COMMISSION } from '../services/settings-defaults';
import { backfillLedger, repairPaymentSources } from '../modules/finance/backfill';
import { ruleResolver } from '../modules/finance/commissions';
import { createRefund, processRefund } from '../modules/finance/refunds';
import { handleReturnReceived } from '../modules/finance/events';
import { postOrderPaid, releaseDueFunds } from '../modules/finance/postings';
import { createCommissionEntries } from '../modules/finance/commissions';
import { fromCents, toCents, vatIncluded } from '../modules/commerce/pricing';
import { SYSTEM } from '../modules/commerce/common';

/** Starting commission rules (one per top-level category). Only filled in when a category has no rule yet, so edits are never overwritten. */
export async function seedCommissionRules(prisma: PrismaClient) {
  // The refund email now says where the money went. Only an unchanged old default is replaced.
  const old = await prisma.notificationTemplate.findUnique({ where: { key: 'refund.processed' } });
  if (old && old.body.includes('to your original payment method. Banks usually show it')) {
    await prisma.notificationTemplate.update({ where: { key: 'refund.processed' }, data: { body: old.body.replace('to your original payment method. Banks usually show it within 3 to 10 business days.', '{{destination}}. If it went back to your card or bank, it usually shows within 3 to 10 business days.'), variables: ['firstName', 'orderNumber', 'amount', 'destination'] } });
  }
  const since = new Date('2020-01-01T00:00:00Z');
  for (const [slug, pct] of Object.entries(DEFAULT_CATEGORY_COMMISSION)) {
    const cat = await prisma.category.findUnique({ where: { slug } });
    if (!cat) continue;
    if (await prisma.commissionRule.count({ where: { categoryId: cat.id, vendorId: null } })) continue;
    await prisma.commissionRule.create({ data: { categoryId: cat.id, ratePct: pct, effectiveFrom: since, note: 'Starting rate agreed in the planning document' } });
  }
}

let mkDemoOrder: ((n: number, product: NonNullable<Awaited<ReturnType<PrismaClient['product']['findFirst']>>>, qty: number, daysAgo: number, province?: string, city?: string) => Promise<{ order: { id: string }; sub: { id: string } }>) | null = null;

/** Orders for a developer's screens: delivered and released, delivered and returned, delivered and still pending. Idempotent. */
export async function seedFinanceSample(prisma: PrismaClient) {
  await backfillLedger(prisma);
  await repairPaymentSources(prisma);
  const customer = await prisma.customer.findFirstOrThrow({ where: { user: { email: 'customer@martify.test' } }, include: { user: true } });
  const noVat = await prisma.product.findFirst({ where: { status: 'PUBLISHED', vendor: { vatRegistered: false, status: 'APPROVED' }, fulfilment: 'VENDOR' } });
  const withVat = await prisma.product.findFirst({ where: { status: 'PUBLISHED', vendor: { vatRegistered: true, status: 'APPROVED' }, fulfilment: 'VENDOR' } });
  if (!noVat || !withVat) return;
  const resolve = await ruleResolver(new Date());

  const mk = async (n: number, product: typeof noVat, qty: number, deliveredDaysAgo: number, province = 'Gauteng', city = 'Johannesburg') => {
    const nn = String(n).padStart(2, '0');
    const orderNumber = `MTF-26-DEMO${nn}`;
    const vendor = await prisma.vendor.findUniqueOrThrow({ where: { id: product.vendorId } });
    const unit = toCents(product.effectivePrice);
    const goods = unit * qty;
    const fee = 5900;
    const rule = resolve(product.vendorId, product.categoryId);
    const commission = Math.round((goods * rule.ratePct) / 100);
    const vat = vendor.vatRegistered ? vatIncluded(goods, 15) : 0;
    const total = goods + fee;
    const delivered = new Date(Date.now() - deliveredDaysAgo * 86_400_000);
    const placed = new Date(delivered.getTime() - 3 * 86_400_000);
    const order = await prisma.order.create({
      data: {
        orderNumber, createdAt: placed, customerId: customer.id, email: customer.user.email, phone: customer.user.mobile, status: 'DELIVERED', paymentState: 'PAID', deliveryMethod: 'HOME_DELIVERY',
        shippingAddress: { recipient: 'Claire Bennett', phone: '+27820000011', line1: '12 Test Street', suburb: 'Rosebank', city, province, postalCode: '2196' },
        subtotal: fromCents(goods), deliveryFee: fromCents(fee), vatTotal: fromCents(vat), total: fromCents(total), totalWeightKg: 1, termsAcceptedAt: placed, paidAt: new Date(placed.getTime() + 240_000),
        payments: { create: { mode: 'mock', reference: `PAY-DEMO00${nn}`, amount: fromCents(total), status: 'COMPLETE', verifiedAt: new Date(placed.getTime() + 240_000), providerPaymentId: `DEMO${nn}`, feeAmount: fromCents(-Math.round(total * 0.035)) } },
      },
    });
    const sub = await prisma.vendorOrder.create({
      data: {
        orderId: order.id, createdAt: placed, vendorId: product.vendorId, subOrderNumber: `${orderNumber}-1`, fulfilment: 'VENDOR', trackingNumber: `MTRDEMO00${nn}`, status: 'DELIVERED', subtotal: fromCents(goods), deliveryFee: fromCents(fee),
        vatAmount: fromCents(vat), commissionAmount: fromCents(commission), vendorAmount: fromCents(goods - commission), total: fromCents(total), weightKg: 1, vatRegistered: vendor.vatRegistered, deliveredAt: delivered, dispatchedAt: new Date(delivered.getTime() - 86_400_000),
      },
    });
    await prisma.orderItem.create({
      data: {
        orderId: order.id, vendorOrderId: sub.id, productId: product.id, categoryId: product.categoryId, name: product.name, sku: product.sku, quantity: qty, listUnitPrice: fromCents(unit), unitPrice: fromCents(unit), lineSubtotal: fromCents(goods),
        vatRate: vendor.vatRegistered ? 15 : 0, vatAmount: fromCents(vat), lineTotal: fromCents(goods), commissionRate: rule.ratePct, commissionRuleId: rule.ruleId, commissionAmount: fromCents(commission), vendorAmount: fromCents(goods - commission), weightKg: 1,
      },
    });
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    // The payment id is the source of both postings, so the payment reconciliation can find the Payment row.
    await prisma.$transaction((tx) => postOrderPaid(tx, order.id, payment.id, Math.round(total * 0.035), SYSTEM));
    await createCommissionEntries(sub.id);
    return { order, sub };
  };
  mkDemoOrder = mk;
  if (await prisma.order.findUnique({ where: { orderNumber: 'MTF-26-DEMO04' } })) { await seedReportingSample(prisma); return; }

  const a = await mk(3, noVat, 1, 12); // delivered, released: waits for the next payout run
  const b = await mk(4, withVat, 2, 10); // delivered, one unit returned and refunded
  await mk(5, noVat, 1, 2); // delivered two days ago: still pending
  await releaseDueFunds();

  const item = await prisma.orderItem.findFirstOrThrow({ where: { vendorOrderId: b.sub.id } });
  const ret = await prisma.returnRequest.create({
    data: {
      reference: 'RET-26-DEMO01', orderId: b.order.id, vendorOrderId: b.sub.id, kind: 'CUSTOMER', status: 'RECEIVED', reason: 'FAULTY', window: 'FAULTY', method: 'PICKUP', details: 'Demo return', requestedAt: new Date(Date.now() - 6 * 86_400_000), receivedAt: new Date(Date.now() - 3 * 86_400_000), refundStatus: 'PENDING_MODULE_4',
      items: { create: { orderItemId: item.id, quantity: 1, receivedQty: 1, outcome: 'RESTOCK' } },
    },
  });
  await handleReturnReceived({ returnId: ret.id, reference: ret.reference, orderId: b.order.id, vendorOrderId: b.sub.id, kind: 'CUSTOMER', items: [{ orderItemId: item.id, quantity: 1, outcome: 'RESTOCK' }] });
  // A goodwill refund to the wallet, so the customer has credit to try part-payment at checkout.
  const goodwill = await prisma.$transaction((tx) => createRefund(tx, { orderId: a.order.id, vendorOrderId: a.sub.id, amountCents: 5000, reason: 'Goodwill credit (demo)', actor: SYSTEM, destination: 'WALLET' }));
  await processRefund(goodwill.id);
  await seedReportingSample(prisma);
}

/**
 * More delivered orders spread over the last two months, across vendors, categories and provinces, with a partial refund,
 * so the reports and dashboards show realistic numbers. Idempotent: skipped once MTF-26-DEMO06 exists.
 */
export async function seedReportingSample(prisma: PrismaClient) {
  if (await prisma.order.findUnique({ where: { orderNumber: 'MTF-26-DEMO06' } })) return;
  if (!mkDemoOrder) return; // only called from seedFinanceSample, which prepares the helper
  const products = await prisma.product.findMany({ where: { status: 'PUBLISHED', fulfilment: 'VENDOR', vendor: { status: 'APPROVED' } }, orderBy: { sku: 'asc' }, take: 12 });
  if (products.length === 0) return;
  const places: [string, string][] = [['Gauteng', 'Pretoria'], ['KwaZulu-Natal', 'Durban'], ['Western Cape', 'Cape Town'], ['Eastern Cape', 'Gqeberha'], ['Free State', 'Bloemfontein'], ['Limpopo', 'Polokwane']];
  let last: { order: { id: string }; sub: { id: string } } | null = null;
  for (let i = 0; i < 8; i++) {
    const [province, city] = places[i % places.length];
    last = await mkDemoOrder(6 + i, products[i % products.length], 1 + (i % 3), 4 + i * 6, province, city);
  }
  await releaseDueFunds();
  if (last) {
    // A partial refund (half the first item) paid to the wallet.
    const full = await prisma.vendorOrder.findFirstOrThrow({ where: { orderId: last.order.id } });
    const part = Math.max(100, Math.round(toCents(full.subtotal) / 4));
    const ref = await prisma.$transaction((tx) => createRefund(tx, { orderId: last!.order.id, vendorOrderId: full.id, amountCents: part, reason: 'Partial refund for a damaged corner (demo)', actor: SYSTEM, destination: 'WALLET' }));
    await processRefund(ref.id);
  }
}
