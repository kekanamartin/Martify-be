import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { forbidden, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { notify } from '../../services/notifications';
import { env } from '../../config/env';
import { fromCents, toCents } from '../commerce/pricing';
import { rand, randomToken, SYSTEM, type Tx } from '../commerce/common';
import { W, credit, getWalletBalances, moneyIn, post } from './ledger';
import { postProviderFee } from './postings';

/**
 * Customer wallet. Credit comes from refunds (always allowed) and from top-ups through PayFast
 * (only while the switch wallet.top_up_enabled is on). Top-ups can only pay for Martify orders:
 * they cannot be sent to another account and are not paid out as cash.
 */

export async function walletRules() {
  const s = await getSettings(['wallet.top_up_enabled', 'wallet.max_balance', 'wallet.part_payment_enabled']);
  return { topUpEnabled: s['wallet.top_up_enabled'] === true, limitCents: toCents(s['wallet.max_balance'] ?? 20000), partPayment: s['wallet.part_payment_enabled'] !== false };
}

export async function customerWalletSummary(customerId: string) {
  const [b, rules] = await Promise.all([getWalletBalances(W.customer(customerId)), walletRules()]);
  const pending = await prisma.walletTopUp.findMany({ where: { customerId, status: 'PENDING' }, select: { amount: true } });
  return {
    available: fromCents(b.available), reserved: fromCents(b.reserved), total: fromCents(b.available + b.reserved), topUpTotal: fromCents(b.topUpTotal), walletId: b.id,
    topUp: { enabled: rules.topUpEnabled, limit: fromCents(rules.limitCents), room: fromCents(Math.max(0, rules.limitCents - b.available - b.reserved - pending.reduce((n, p) => n + toCents(p.amount), 0))) },
    partPaymentEnabled: rules.partPayment,
    notices: ['Top-ups can only be used to pay for Martify orders.', 'Top-ups cannot be sent to other accounts or paid out as cash.', 'Refund credit can always be used on a new order.'],
  };
}

/** How much wallet credit may be used on an order of this size (for the checkout page). */
export async function walletForCheckout(customerId: string, totalCents: number) {
  const [b, rules] = await Promise.all([getWalletBalances(W.customer(customerId)), walletRules()]);
  const usable = Math.min(b.available, totalCents);
  const canFull = b.available >= totalCents;
  const allowed = usable > 0 && (rules.partPayment || canFull);
  return { available: fromCents(b.available), usable: allowed ? fromCents(usable) : 0, canPayInFull: canFull, partPaymentEnabled: rules.partPayment };
}

/** Works out how much wallet credit an order takes, with the part-payment rule enforced. */
export async function walletShare(customerId: string, totalCents: number, requested: number | undefined) {
  if (!requested || requested <= 0) return 0;
  const { usable, canPayInFull, partPaymentEnabled } = await walletForCheckout(customerId, totalCents);
  const want = Math.min(toCents(requested), toCents(usable));
  if (want <= 0) throw unprocessable('There is no wallet credit to use.', { fields: { walletAmount: 'No credit available.' } });
  if (!partPaymentEnabled && want < totalCents && !canPayInFull) throw unprocessable('Part-payment with the wallet is switched off. Pay with PayFast, or use the wallet only when it covers the whole order.', { fields: { walletAmount: 'Part-payment is off.' } });
  return want;
}

// ───────────────────────────── top-ups

export async function createTopUp(customerId: string, amountCents: number, user: { id: string; email: string }) {
  const rules = await walletRules();
  if (!rules.topUpEnabled) throw forbidden('Wallet top-ups are not available yet.');
  if (!Number.isInteger(amountCents) || amountCents < 100) throw unprocessable('The smallest top-up is R1.00.', { fields: { amount: 'Too small.' } });
  const b = await getWalletBalances(W.customer(customerId));
  const pending = await prisma.walletTopUp.aggregate({ where: { customerId, status: 'PENDING', createdAt: { gt: new Date(Date.now() - 3_600_000) } }, _sum: { amount: true } });
  const after = b.available + b.reserved + toCents(pending._sum.amount ?? 0) + amountCents;
  if (after > rules.limitCents) {
    const room = Math.max(0, rules.limitCents - b.available - b.reserved - toCents(pending._sum.amount ?? 0));
    throw unprocessable(`Your wallet can hold at most ${rand(fromCents(rules.limitCents))}. You can add up to ${rand(fromCents(room))} now.`, { fields: { amount: 'Over the wallet limit.' } });
  }
  const top = await prisma.walletTopUp.create({ data: { customerId, reference: `TUP-${randomToken(12)}`, mode: env.PAYFAST_MODE, amount: fromCents(amountCents) } });
  void user;
  return top;
}

export async function completeTopUp(topUpId: string, providerPaymentId: string | null, feeCents: number | null): Promise<'processed' | 'duplicate'> {
  const result = await prisma.$transaction(async (tx: Tx) => {
    const { count } = await tx.walletTopUp.updateMany({ where: { id: topUpId, status: { in: ['PENDING', 'FAILED', 'CANCELLED'] } }, data: { status: 'COMPLETE', providerPaymentId, feeAmount: feeCents ? fromCents(feeCents) : null, completedAt: new Date() } });
    if (count !== 1) return null;
    const t = await tx.walletTopUp.findUniqueOrThrow({ where: { id: topUpId } });
    const cents = toCents(t.amount);
    await post(tx, {
      reference: `TOPUP:${t.id}`, kind: 'WALLET_TOP_UP', description: 'Wallet top-up (can only be used to pay for Martify orders; not refundable as cash)', sourceType: 'TOP_UP', sourceId: t.id, actor: SYSTEM,
      legs: [moneyIn('PAYFAST', cents, 'Top-up through PayFast'), credit(W.customer(t.customerId), 'AVAILABLE', cents, 'Top-up')],
    });
    await tx.$executeRaw`UPDATE "wallets" SET "top_up_total" = "top_up_total" + ${t.amount}::numeric WHERE "owner_key" = ${`CUSTOMER:${t.customerId}`}`;
    if (feeCents && feeCents > 0) await postProviderFee(tx, null, `top-up ${t.reference}`, `topup:${t.id}`, feeCents);
    return t;
  });
  if (!result) return 'duplicate';
  const c = await prisma.customer.findUnique({ where: { id: result.customerId }, include: { user: true } });
  const b = await getWalletBalances(W.customer(result.customerId));
  if (c) await notify('wallet.topup_done', { userId: c.userId, email: c.user.email }, { firstName: c.user.firstName, amount: rand(result.amount), balance: rand(fromCents(b.available)) }, '/account/wallet').catch((err) => logger.error({ err }, 'top-up notice failed'));
  return 'processed';
}

export async function failTopUp(topUpId: string, status: 'FAILED' | 'CANCELLED') {
  const { count } = await prisma.walletTopUp.updateMany({ where: { id: topUpId, status: 'PENDING' }, data: { status } });
  return count === 1 ? 'processed' : 'duplicate';
}

export const topUpView = (t: { id: string; reference: string; amount: unknown; status: string; createdAt: Date; completedAt: Date | null }) => ({
  id: t.id, reference: t.reference, amount: Number(t.amount), status: t.status, createdAt: t.createdAt.toISOString(), completedAt: t.completedAt?.toISOString() ?? null,
});
