import { prisma } from '../src/lib/prisma';
import { seedFinanceSample } from '../src/seed/finance';
import { repairPaymentSources } from '../src/modules/finance/backfill';
import { runReport, reportJson } from '../src/modules/reports/engine';
import { runReconciliation } from '../src/modules/finance/reconcile';

/** The demo data must pass the payment reconciliation report on its own, and old demo postings must be repairable. */

const report = async () => reportJson((await runReport('payment-reconciliation', {}))!);

describe('seeded demo data and the payment reconciliation report', () => {
  it('every check passes after seeding, a second seed changes nothing, and the finance reconciliation agrees', async () => {
    await seedFinanceSample(prisma);
    const demo = await prisma.order.count({ where: { orderNumber: { startsWith: 'MTF-26-DEMO' } } });
    expect(demo).toBeGreaterThan(5);
    const r = await report();
    expect(r.rows.every((x: { difference: number }) => x.difference === 0)).toBe(true);
    expect(r.allChecksPass).toBe(true);
    // Postings of demo orders point at the Payment row.
    const orders = await prisma.order.findMany({ where: { orderNumber: { startsWith: 'MTF-26-DEMO' } }, include: { payments: true } });
    const posts = await prisma.ledgerPosting.findMany({ where: { kind: { in: ['ORDER_PAID', 'PROVIDER_FEE'] }, orderId: { in: orders.map((o) => o.id) } } });
    expect(posts.length).toBeGreaterThan(0);
    for (const p of posts) expect(orders.find((o) => o.id === p.orderId)!.payments.map((x) => x.id)).toContain(p.sourceId);
    const before = await prisma.ledgerPosting.count();
    await seedFinanceSample(prisma);
    expect(await prisma.ledgerPosting.count()).toBe(before);
    expect((await runReconciliation(null)).ok).toBe(true);
  });

  it('repairs old demo postings that used the order id as source, without changing any amount, and refuses any other ledger change', async () => {
    const demoOrder = await prisma.order.findFirstOrThrow({ where: { orderNumber: 'MTF-26-DEMO04' } });
    const posting = await prisma.ledgerPosting.findFirstOrThrow({ where: { kind: 'ORDER_PAID', orderId: demoOrder.id }, include: { lines: true } });
    const payId = posting.sourceId!;
    const sum = (l: { amount: unknown }[]) => l.reduce((n, x) => n + Number(x.amount), 0);
    // Without the switch nothing can be changed.
    await expect(prisma.ledgerPosting.update({ where: { id: posting.id }, data: { sourceId: posting.orderId } })).rejects.toThrow(/cannot be changed/);
    // With the switch only the source id may change; the description may not.
    await expect(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('martify.ledger_source_repair','on',true)`;
      await tx.ledgerPosting.update({ where: { id: posting.id }, data: { description: 'changed' } });
    })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.ledgerLine.update({ where: { id: posting.lines[0].id }, data: { memo: 'x' } })).rejects.toThrow(/cannot be changed/);
    // Put the old (wrong) source back through the same narrow door, then repair it.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('martify.ledger_source_repair','on',true)`;
      await tx.ledgerPosting.update({ where: { id: posting.id }, data: { sourceId: posting.orderId } });
    });
    expect((await report()).allChecksPass).toBe(false);
    expect(await repairPaymentSources(prisma)).toBeGreaterThanOrEqual(1);
    expect((await prisma.ledgerPosting.findUniqueOrThrow({ where: { id: posting.id } })).sourceId).toBe(payId);
    const after = await prisma.ledgerLine.findMany({ where: { postingId: posting.id } });
    expect(sum(after)).toBe(sum(posting.lines));
    expect((await report()).allChecksPass).toBe(true);
    expect(await repairPaymentSources(prisma)).toBe(0);
    expect((await runReconciliation(null)).ok).toBe(true);
  });
});
