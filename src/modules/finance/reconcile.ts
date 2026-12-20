import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { formatSaDateTime } from '../../lib/datetime';
import type { Actor } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';

/**
 * The reconciliation check. It proves, to the cent, that:
 *  1. every posting balances (debits = credits)
 *  2. every wallet balance equals the sum of its ledger lines
 *  3. money in = money out + what the wallets hold
 *  4. what the ledger says came in through PayFast equals the payments and top-ups that were confirmed,
 *     and what went out equals the refunds that were paid
 * Any difference is listed with its amount; nothing is corrected automatically.
 */
export interface Difference { check: string; what: string; cents: number }

export async function runReconciliation(actor: Actor | null = null) {
  const diffs: Difference[] = [];

  const bad = await prisma.$queryRaw<{ reference: string; diff: string }[]>`
    SELECT p."reference", SUM(CASE WHEN l."direction" = 'DEBIT' THEN l."amount" ELSE -l."amount" END)::text AS diff
    FROM "ledger_postings" p JOIN "ledger_lines" l ON l."posting_id" = p."id" GROUP BY p."id", p."reference"
    HAVING SUM(CASE WHEN l."direction" = 'DEBIT' THEN l."amount" ELSE -l."amount" END) <> 0`;
  for (const b of bad) diffs.push({ check: 'POSTING_BALANCE', what: `Posting ${b.reference} does not balance`, cents: toCents(b.diff) });

  const wallets = await prisma.$queryRaw<{ id: string; owner_key: string; bucket: string; stored: string; summed: string }[]>`
    SELECT w."id", w."owner_key", b."bucket", b."stored", COALESCE(s."net", 0)::text AS summed FROM "wallets" w
    CROSS JOIN LATERAL (VALUES ('AVAILABLE', w."available"), ('PENDING', w."pending"), ('RESERVED', w."reserved")) AS b("bucket", "stored")
    LEFT JOIN (SELECT "wallet_id", "bucket"::text AS bucket, SUM(CASE WHEN "direction" = 'CREDIT' THEN "amount" ELSE -"amount" END) AS net FROM "ledger_lines" WHERE "wallet_id" IS NOT NULL GROUP BY 1, 2) s
      ON s."wallet_id" = w."id" AND s."bucket" = b."bucket"`;
  let walletTotal = 0;
  for (const w of wallets) {
    const stored = toCents(w.stored);
    const summed = toCents(w.summed);
    walletTotal += summed;
    if (stored !== summed) diffs.push({ check: 'WALLET_BALANCE', what: `${w.owner_key} ${w.bucket.toLowerCase()}: stored ${fromCents(stored).toFixed(2)}, ledger ${fromCents(summed).toFixed(2)}`, cents: stored - summed });
  }

  const ext = await prisma.$queryRaw<{ external: string; direction: string; kind: string; total: string }[]>`
    SELECT l."external", l."direction"::text AS direction, p."kind", SUM(l."amount")::text AS total FROM "ledger_lines" l JOIN "ledger_postings" p ON p."id" = l."posting_id" WHERE l."external" IS NOT NULL GROUP BY 1, 2, 3`;
  const moneyIn = ext.filter((e) => e.direction === 'DEBIT').reduce((n, e) => n + toCents(e.total), 0);
  const moneyOut = ext.filter((e) => e.direction === 'CREDIT').reduce((n, e) => n + toCents(e.total), 0);
  if (moneyIn - moneyOut !== walletTotal) diffs.push({ check: 'MONEY_IN_OUT', what: `Money in ${fromCents(moneyIn).toFixed(2)} − out ${fromCents(moneyOut).toFixed(2)} is not what the wallets hold (${fromCents(walletTotal).toFixed(2)})`, cents: moneyIn - moneyOut - walletTotal });

  const pf = (dir: string, kinds?: string[], not?: string[]) => ext.filter((e) => e.external === 'PAYFAST' && e.direction === dir && (!kinds || kinds.includes(e.kind)) && (!not || !not.includes(e.kind))).reduce((n, e) => n + toCents(e.total), 0);
  const paid = await prisma.payment.aggregate({ where: { status: { in: ['COMPLETE', 'PARTIALLY_REFUNDED', 'REFUNDED'] }, provider: 'payfast' }, _sum: { amount: true } });
  const tops = await prisma.walletTopUp.aggregate({ where: { status: 'COMPLETE' }, _sum: { amount: true } });
  const expectedIn = toCents(paid._sum.amount ?? 0) + toCents(tops._sum.amount ?? 0);
  if (pf('DEBIT') !== expectedIn) diffs.push({ check: 'PAYFAST_IN', what: `PayFast money in per ledger ${fromCents(pf('DEBIT')).toFixed(2)}, per confirmed payments and top-ups ${fromCents(expectedIn).toFixed(2)}`, cents: pf('DEBIT') - expectedIn });
  const refunds = await prisma.refund.findMany({ where: { status: 'COMPLETED' }, select: { amount: true, walletAmount: true } });
  const expectedOut = refunds.reduce((n, r) => n + toCents(r.amount) - toCents(r.walletAmount), 0);
  const ledgerOut = pf('CREDIT', undefined, ['PROVIDER_FEE']);
  if (ledgerOut !== expectedOut) diffs.push({ check: 'PAYFAST_OUT', what: `Refunds paid through PayFast per ledger ${fromCents(ledgerOut).toFixed(2)}, per refunds ${fromCents(expectedOut).toFixed(2)}`, cents: ledgerOut - expectedOut });

  const largest = diffs.reduce((n, d) => Math.max(n, Math.abs(d.cents)), 0);
  const details = {
    moneyIn: fromCents(moneyIn), moneyOut: fromCents(moneyOut), held: fromCents(walletTotal), postings: await prisma.ledgerPosting.count(), wallets: wallets.length / 3,
    checks: ['Every posting balances', 'Every wallet balance equals its ledger lines', 'Money in = money out + wallet balances', 'PayFast in and out agree with payments, top-ups and refunds'], differences: diffs.map((d) => ({ ...d, amount: fromCents(d.cents) })),
  };
  const run = await prisma.reconciliationRun.create({ data: { ok: diffs.length === 0, differenceCents: BigInt(largest), details, ranById: actor?.id ?? null } });
  if (diffs.length) logger.error({ diffs }, 'reconciliation found differences');
  return reconciliationView(run);
}

export const reconciliationView = (r: { id: string; ok: boolean; differenceCents: bigint; details: unknown; createdAt: Date }) => ({
  id: r.id, ok: r.ok, differenceCents: Number(r.differenceCents), difference: fromCents(Number(r.differenceCents)), details: r.details, at: r.createdAt.toISOString(), atText: formatSaDateTime(r.createdAt),
});
