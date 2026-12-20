import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { notify } from '../../services/notifications';
import { formatSaDateTime } from '../../lib/datetime';
import { audit } from '../../services/audit';
import { rand, type Actor, type Tx } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';
import { nextReference } from '../logistics/references';
import { W, credit, debit, moneyOut, post, type Leg } from './ledger';
import { releaseDueFunds } from './postings';

/**
 * Vendor payouts. A payout run looks at every vendor's AVAILABLE balance (money that was released
 * seven days after delivery, minus refunds and recoveries). Per vendor:
 *  - below the minimum (R100 by default), or nothing left after refunds: carried over to the next run
 *  - bank account not verified: on hold
 *  - otherwise a settlement is created. Finance approves it (the money is set aside) and marks it paid
 *    with the reference of the bank transfer they made by hand. There is no bank connection.
 */

interface Group { vendorOrderId: string | null; net: number }

/** What a vendor is owed, parcel by parcel (credits minus debits on the AVAILABLE bucket). */
async function availableByParcel(tx: Tx, vendorId: string): Promise<Group[]> {
  const w = await tx.wallet.findUnique({ where: { ownerKey: `VENDOR:${vendorId}` } });
  if (!w) return [];
  const rows = await tx.$queryRaw<{ vo: string | null; net: string }[]>`
    SELECT "vendor_order_id"::text AS vo, COALESCE(SUM(CASE WHEN "direction" = 'CREDIT' THEN "amount" ELSE -"amount" END), 0)::text AS net
    FROM "ledger_lines" WHERE "wallet_id" = ${w.id}::uuid AND "bucket" = 'AVAILABLE'::"LedgerBucket" GROUP BY "vendor_order_id"`;
  return rows.map((r) => ({ vendorOrderId: r.vo, net: toCents(r.net) })).filter((g) => g.net !== 0);
}


/**
 * What a reader needs to see for one settlement: gross sales (item value), commission, refunds and recoveries, and what is left.
 * Gross - commission - refunds + other = net, always. "Other" is whatever else sits in the vendor's share (for example the delivery fee
 * share of a parcel). The payout amount itself (net) comes from the ledger and is not touched here.
 * A parcel that was already paid in an earlier settlement only brings its refund side now (a recovery).
 */
export async function settlementBreakdown(tx: Tx, groups: Group[], before: Date | null) {
  const ids = groups.map((g) => g.vendorOrderId).filter((x): x is string => !!x);
  const paidBefore = new Set((await tx.settlementLine.findMany({
    where: { vendorOrderId: { in: ids }, kind: 'SALE', settlement: { status: { in: ['CREATED', 'APPROVED', 'PAID'] }, ...(before ? { createdAt: { lt: before } } : {}) } },
    select: { vendorOrderId: true },
  })).map((l) => l.vendorOrderId));
  const entries = await tx.commissionEntry.findMany({ where: { vendorOrderId: { in: ids } } });
  let sales = 0; let refunds = 0; let commission = 0; let commissionVat = 0; let salesVat = 0;
  for (const e of entries) {
    const isSale = e.kind === 'SALE';
    if (isSale && paidBefore.has(e.vendorOrderId)) continue;
    const sign = isSale ? 1 : -1;
    if (isSale) { sales += toCents(e.baseAmount); salesVat += toCents(e.salesVat); } else refunds += toCents(e.baseAmount);
    commission += sign * toCents(e.commissionAmount);
    commissionVat += sign * toCents(e.commissionVat);
  }
  const net = groups.reduce((n, g) => n + g.net, 0);
  // Whatever is still unexplained is either money taken back for a refund that has no commission reversal (a goodwill or part refund:
  // a recovery, shown with the refunds) or, if positive, something else added to the payout (shown on its own).
  const rest = net - (sales - commission - refunds);
  const recoveries = rest < 0 ? -rest : 0;
  const other = rest > 0 ? rest : 0;
  return { sales, refunds: refunds + recoveries, commission, commissionVat, salesVat, other, net };
}

export async function createPayoutRun(actor: Actor, opts: { now?: Date; releaseFirst?: boolean } = {}) {
  const now = opts.now ?? new Date();
  if (opts.releaseFirst !== false) await releaseDueFunds(now);
  const s = await getSettings(['payout.minimum']);
  const minimum = toCents(s['payout.minimum'] ?? 100);
  const vendors = await prisma.vendor.findMany({ include: { bankAccount: true }, orderBy: { businessName: 'asc' } });
  return prisma.$transaction(async (tx) => {
    const open = await tx.payoutRun.findFirst({ where: { status: 'DRAFT' } });
    if (open) throw conflict(`Payout run ${open.reference} is still waiting for review. Approve or cancel it first.`);
    const run = await tx.payoutRun.create({ data: { reference: await nextReference(tx, 'PO'), cutoffAt: now, createdById: actor.id } });
    let created = 0;
    for (const v of vendors) {
      const groups = await availableByParcel(tx, v.id);
      const net = groups.reduce((n, g) => n + g.net, 0);
      if (!groups.length) continue;
      const verified = Boolean(v.bankAccount?.verified);
      const status = !verified ? 'ON_HOLD' : net < minimum ? 'CARRIED_OVER' : 'CREATED';
      const note = !verified ? 'Bank account not verified. Nothing is paid until Finance verifies it.' : net <= 0 ? 'Refunds are more than what is owed. The difference comes off the next payout.' : net < minimum ? `Below the minimum payout of ${rand(fromCents(minimum))}. It is added to the next payout.` : null;
      const ids = groups.map((g) => g.vendorOrderId).filter((x): x is string => !!x);
      const b = await settlementBreakdown(tx, groups, run.createdAt);
      const { sales, refunds, commission, commissionVat, salesVat } = b;
      const parcels = await tx.vendorOrder.findMany({ where: { id: { in: ids } }, select: { id: true, subOrderNumber: true } });
      await tx.settlement.create({
        data: {
          reference: await nextReference(tx, 'STL'), runId: run.id, vendorId: v.id, status, salesAmount: fromCents(sales), commissionAmount: fromCents(commission), commissionVat: fromCents(commissionVat), salesVat: fromCents(salesVat),
          refundAmount: fromCents(refunds), otherAmount: fromCents(b.other), netAmount: fromCents(net), vatRegistered: v.vatRegistered, bankVerified: verified, note,
          lines: { create: groups.map((g) => ({ vendorOrderId: g.vendorOrderId, kind: g.net > 0 ? 'SALE' : 'REFUND', description: g.vendorOrderId ? `${g.net > 0 ? 'Sale' : 'Refund taken back'}: parcel ${parcels.find((p) => p.id === g.vendorOrderId)?.subOrderNumber ?? ''}`.trim() : 'Other changes', amount: fromCents(g.net) })) },
        },
      });
      created += 1;
    }
    return { run: await tx.payoutRun.findUniqueOrThrow({ where: { id: run.id } }), settlements: created };
  }, { timeout: 60_000 });
}

/** Finance approves the run: for each payable settlement the money is moved from AVAILABLE to RESERVED (set aside for the bank transfer). */
export async function approvePayoutRun(runId: string, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const run = await tx.payoutRun.findUnique({ where: { id: runId }, include: { settlements: { include: { lines: true } } } });
    if (!run) throw notFound('Payout run');
    if (run.status !== 'DRAFT') throw conflict('This payout run was already handled.');
    for (const st of run.settlements.filter((x) => x.status === 'CREATED')) {
      // Re-check: the vendor's balance can change between creating and approving the run.
      const groups = await availableByParcel(tx, st.vendorId);
      const net = groups.reduce((n, g) => n + g.net, 0);
      if (net !== toCents(st.netAmount)) {
        await tx.settlement.update({ where: { id: st.id }, data: { status: 'CARRIED_OVER', note: 'The balance changed after the run was created. It is added to the next payout.' } });
        continue;
      }
      const bank = await tx.vendorBankAccount.findUnique({ where: { vendorId: st.vendorId } });
      if (!bank?.verified) {
        await tx.settlement.update({ where: { id: st.id }, data: { status: 'ON_HOLD', bankVerified: false, note: 'Bank account is no longer verified.' } });
        continue;
      }
      const legs: Leg[] = groups.map((g) => (g.net > 0 ? debit(W.vendor(st.vendorId), 'AVAILABLE', g.net, st.reference, g.vendorOrderId) : credit(W.vendor(st.vendorId), 'AVAILABLE', -g.net, `${st.reference} (refund taken back)`, g.vendorOrderId)));
      legs.push(credit(W.vendor(st.vendorId), 'RESERVED', net, `Payout ${st.reference}`));
      await post(tx, { reference: `PAYOUT_RESERVE:${st.id}`, kind: 'PAYOUT_RESERVED', description: `Payout ${st.reference} set aside`, sourceType: 'PAYOUT', sourceId: st.id, actor, legs });
      await tx.settlement.update({ where: { id: st.id }, data: { status: 'APPROVED' } });
    }
    return tx.payoutRun.update({ where: { id: run.id }, data: { status: 'APPROVED', approvedById: actor.id, approvedAt: new Date() } });
  }, { timeout: 60_000 });
}

export async function cancelPayoutRun(runId: string) {
  const run = await prisma.payoutRun.findUnique({ where: { id: runId } });
  if (!run) throw notFound('Payout run');
  if (run.status !== 'DRAFT') throw conflict('Only a run waiting for review can be cancelled.');
  return prisma.payoutRun.update({ where: { id: runId }, data: { status: 'CANCELLED' } });
}

/** Finance paid the vendor by bank transfer and enters the bank reference. */
export async function markSettlementPaid(settlementId: string, paidReference: string, actor: Actor) {
  const ref = paidReference.trim();
  if (!ref) throw unprocessable('Enter the bank payment reference.', { fields: { reference: 'Required.' } });
  const done = await prisma.$transaction(async (tx) => {
    const st = await tx.settlement.findUnique({ where: { id: settlementId }, include: { vendor: true } });
    if (!st) throw notFound('Settlement');
    if (st.status !== 'APPROVED') throw conflict('Only an approved settlement can be marked as paid.');
    const cents = toCents(st.netAmount);
    await post(tx, {
      reference: `PAYOUT_PAID:${st.id}`, kind: 'PAYOUT_PAID', description: `Payout ${st.reference} paid to the vendor (bank reference ${ref})`, sourceType: 'PAYOUT', sourceId: st.id, actor,
      legs: [debit(W.vendor(st.vendorId), 'RESERVED', cents, `Payout ${st.reference}`), moneyOut('BANK', cents, `Payout ${st.reference}`)],
    });
    const updated = await tx.settlement.update({ where: { id: st.id }, data: { status: 'PAID', paidReference: ref, paidAt: new Date(), paidById: actor.id } });
    const left = await tx.settlement.count({ where: { runId: st.runId, status: 'APPROVED' } });
    if (left === 0) await tx.payoutRun.update({ where: { id: st.runId }, data: { status: 'PAID', paidAt: new Date() } });
    return { updated, vendor: st.vendor };
  });
  await notify('payout.paid', { userId: done.vendor.ownerUserId, email: done.vendor.email }, { vendorName: done.vendor.businessName, amount: rand(done.updated.netAmount), reference: ref, vendorLink: `${env.APP_URL}/vendor/payouts` }, '/vendor/payouts')
    .catch((err) => logger.error({ err }, 'payout notice failed'));
  return done.updated;
}

type SettlementRow = Prisma.SettlementGetPayload<{ include: { lines: true } }> & { vendor?: { businessName: string }; run?: { reference: string } };
export const settlementView = (s: SettlementRow) => ({
  id: s.id, reference: s.reference, runId: s.runId, run: s.run?.reference ?? null, vendorId: s.vendorId, vendor: s.vendor?.businessName ?? null, status: s.status,
  sales: Number(s.salesAmount), commission: Number(s.commissionAmount), commissionVat: Number(s.commissionVat), salesVat: Number(s.salesVat), refunds: Number(s.refundAmount), other: Number(s.otherAmount), net: Number(s.netAmount),
  vatRegistered: s.vatRegistered, bankVerified: s.bankVerified, note: s.note, paidReference: s.paidReference, paidAt: s.paidAt?.toISOString() ?? null, paidAtText: s.paidAt ? formatSaDateTime(s.paidAt) : null,
  createdAt: s.createdAt.toISOString(), createdAtText: formatSaDateTime(s.createdAt),
  lines: s.lines.map((l) => ({ id: l.id, kind: l.kind, description: l.description, amount: Number(l.amount) })),
});

/** The weekly job: runs on the day set in Settings (payout.run_weekday) and does nothing if a run is already waiting. */
export async function weeklyPayoutJob(now = new Date()) {
  const s = await getSettings(['payout.run_weekday']);
  const sa = new Date(now.getTime() + 2 * 3_600_000); // South Africa is UTC+2 all year
  const weekday = ((sa.getUTCDay() + 6) % 7) + 1;
  if (weekday !== Number(s['payout.run_weekday'] ?? 5)) return { skipped: true as const };
  const open = await prisma.payoutRun.findFirst({ where: { status: 'DRAFT' } });
  if (open) return { skipped: true as const };
  const r = await createPayoutRun({ id: null, role: 'SYSTEM' }, { now });
  await audit(null, 'payout.run_create', 'payout_run', r.run.id, undefined, { reference: r.run.reference, settlements: r.settlements, by: 'weekly job' });
  return { skipped: false as const, run: r.run.reference, settlements: r.settlements };
}

/** Recalculates the readable breakdown of settlements made before the columns were fixed. Payout amounts are never changed. Safe to run again. */
export async function rebuildSettlementBreakdowns() {
  const all = await prisma.settlement.findMany({ include: { lines: true }, orderBy: { createdAt: 'asc' } });
  let changed = 0;
  for (const st of all) {
    const groups: Group[] = st.lines.map((l) => ({ vendorOrderId: l.vendorOrderId, net: toCents(l.amount) }));
    const b = await prisma.$transaction((tx) => settlementBreakdown(tx, groups, st.createdAt));
    const data = { salesAmount: fromCents(b.sales), commissionAmount: fromCents(b.commission), commissionVat: fromCents(b.commissionVat), salesVat: fromCents(b.salesVat), refundAmount: fromCents(b.refunds), otherAmount: fromCents(b.other) };
    if (Number(st.salesAmount) !== Number(data.salesAmount) || Number(st.refundAmount) !== Number(data.refundAmount) || Number(st.otherAmount) !== Number(data.otherAmount) || Number(st.commissionAmount) !== Number(data.commissionAmount)) {
      await prisma.settlement.update({ where: { id: st.id }, data });
      changed += 1;
    }
  }
  return changed;
}
