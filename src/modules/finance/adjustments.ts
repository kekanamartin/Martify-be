import crypto from 'node:crypto';
import type { LedgerBucket } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { notFound, unprocessable } from '../../lib/errors';
import type { Actor } from '../commerce/common';
import { credit, debit, post } from './ledger';
import type { Leg } from './ledger';

/**
 * A manual adjustment: Finance corrects a wallet by hand, always with a written reason. The other side of the posting is the
 * Martify wallet, so the books still balance. Adjustments are never silent: the caller writes an audit entry, and the posting
 * stays in the ledger (a mistake is fixed with another adjustment, not by editing).
 */
export async function manualAdjustment(actor: Actor, b: { walletId: string; bucket: LedgerBucket; direction: 'CREDIT' | 'DEBIT'; amountCents: number; reason: string }) {
  if (!Number.isInteger(b.amountCents) || b.amountCents <= 0) throw unprocessable('Enter an amount above zero.', { fields: { amount: 'Enter an amount above zero.' } });
  const w = await prisma.wallet.findUnique({ where: { id: b.walletId } });
  if (!w) throw notFound('Wallet');
  if (w.type === 'MARTIFY') throw unprocessable('Pick a customer, vendor, Retail Point or delivery partner wallet. The Martify wallet is the other side of every adjustment.', { fields: { walletId: 'Not allowed.' } });
  const ref = { type: w.type, ownerId: w.ownerId };
  const martify = { type: 'MARTIFY' as const, ownerId: null };
  const legs: Leg[] = b.direction === 'CREDIT'
    ? [debit(martify, 'AVAILABLE', b.amountCents), credit(ref, b.bucket, b.amountCents)]
    : [debit(ref, b.bucket, b.amountCents), credit(martify, 'AVAILABLE', b.amountCents)];
  const reference = `ADJ:${crypto.randomUUID()}`;
  const out = await prisma.$transaction((tx) => post(tx, {
    reference, kind: 'MANUAL_ADJUSTMENT', description: `Manual adjustment: ${b.reason}`.slice(0, 200), sourceType: 'ADJUSTMENT', sourceId: w.id, actor, legs,
  }));
  return { postingId: out.id, reference, walletOwnerKey: w.ownerKey };
}
