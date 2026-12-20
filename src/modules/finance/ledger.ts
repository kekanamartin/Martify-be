import type { LedgerBucket, Prisma, WalletType } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { conflict, unprocessable } from '../../lib/errors';
import { formatSaDateTime } from '../../lib/datetime';
import type { Actor, Tx } from '../commerce/common';
import { fromCents, toCents } from '../commerce/pricing';

/**
 * The double-entry ledger. Every movement of money is one posting with balanced debit and credit lines.
 *  - A wallet has three buckets: AVAILABLE (can be used or paid out), PENDING (earned, not yet released)
 *    and RESERVED (set aside for an order or a payout).
 *  - CREDIT adds to a bucket, DEBIT takes from it. PAYFAST and BANK are accounts outside the wallets:
 *    money coming in debits them, money going out credits them.
 *  - Postings are never changed. A mistake is fixed with a reversing posting.
 *  - The posting reference identifies the business event, so replaying an event never posts twice.
 * Amounts are whole cents in code and Decimal(14,2) in the database.
 */

export type External = 'PAYFAST' | 'BANK';
export interface WalletRef { type: WalletType; ownerId: string | null }

export const W = {
  customer: (id: string): WalletRef => ({ type: 'CUSTOMER', ownerId: id }),
  vendor: (id: string): WalletRef => ({ type: 'VENDOR', ownerId: id }),
  retailPoint: (id: string): WalletRef => ({ type: 'RETAIL_POINT', ownerId: id }),
  driver: (id: string): WalletRef => ({ type: 'DELIVERY_PARTNER', ownerId: id }),
  martify: (): WalletRef => ({ type: 'MARTIFY', ownerId: null }),
};
const keyOf = (w: WalletRef) => `${w.type}:${w.ownerId ?? 'MAIN'}`;

export interface Leg {
  wallet?: WalletRef;
  bucket?: LedgerBucket;
  external?: External;
  direction: 'DEBIT' | 'CREDIT';
  cents: number;
  memo?: string;
  vendorOrderId?: string | null;
}
export const debit = (wallet: WalletRef, bucket: LedgerBucket, cents: number, memo?: string, vendorOrderId?: string | null): Leg => ({ wallet, bucket, direction: 'DEBIT', cents, memo, vendorOrderId });
export const credit = (wallet: WalletRef, bucket: LedgerBucket, cents: number, memo?: string, vendorOrderId?: string | null): Leg => ({ wallet, bucket, direction: 'CREDIT', cents, memo, vendorOrderId });
export const moneyIn = (external: External, cents: number, memo?: string): Leg => ({ external, direction: 'DEBIT', cents, memo });
export const moneyOut = (external: External, cents: number, memo?: string): Leg => ({ external, direction: 'CREDIT', cents, memo });

export interface PostInput {
  /** Identifies the business event, e.g. PAYMENT:<id>. Posting it twice does nothing the second time. */
  reference: string;
  kind: string;
  /** Plain English, shown on statements. */
  description: string;
  sourceType: 'ORDER' | 'PAYMENT' | 'RETURN' | 'REFUND' | 'PAYOUT' | 'ADJUSTMENT' | 'TOP_UP' | 'FEE' | 'RELEASE' | 'WALLET';
  sourceId?: string | null;
  orderId?: string | null;
  actor: Actor;
  legs: Leg[];
  reversesId?: string | null;
}

/** Wallets of these kinds may go below zero (a vendor whose refunds exceed what is left is paid less next time). */
const MAY_GO_NEGATIVE: Record<WalletType, LedgerBucket[]> = {
  CUSTOMER: [],
  VENDOR: ['AVAILABLE', 'PENDING'],
  RETAIL_POINT: [],
  DELIVERY_PARTNER: [],
  MARTIFY: ['AVAILABLE', 'PENDING', 'RESERVED'],
};
const COLUMN: Record<LedgerBucket, 'available' | 'pending' | 'reserved'> = { AVAILABLE: 'available', PENDING: 'pending', RESERVED: 'reserved' };

export async function ensureWallet(tx: Tx, ref: WalletRef) {
  const ownerKey = keyOf(ref);
  const found = await tx.wallet.findUnique({ where: { ownerKey } });
  if (found) return found;
  await tx.$executeRaw`INSERT INTO "wallets" ("id","type","owner_id","owner_key","updated_at") VALUES (gen_random_uuid(), ${ref.type}::"WalletType", ${ref.ownerId}::uuid, ${ownerKey}, NOW()) ON CONFLICT ("owner_key") DO NOTHING`;
  return tx.wallet.findUniqueOrThrow({ where: { ownerKey } });
}

export const centsOf = (v: unknown) => toCents(v);

export function checkBalanced(legs: Leg[]) {
  if (legs.length < 2) throw unprocessable('A ledger posting needs at least two lines.');
  let d = 0;
  let c = 0;
  for (const l of legs) {
    if (!Number.isInteger(l.cents) || l.cents <= 0) throw unprocessable('Ledger amounts must be whole cents above zero.');
    if (!!l.wallet === !!l.external) throw unprocessable('Each ledger line needs a wallet bucket or an outside account, not both.');
    if (l.wallet && !l.bucket) throw unprocessable('A wallet line needs a bucket.');
    if (l.direction === 'DEBIT') d += l.cents; else c += l.cents;
  }
  if (d !== c) throw unprocessable(`The posting does not balance (debits ${d}, credits ${c}).`);
}

/** Drops lines of zero cents so callers can build legs from shares that may be nothing. */
export const nonZero = (legs: Leg[]) => legs.filter((l) => l.cents !== 0);

export async function post(tx: Tx, p: PostInput): Promise<{ id: string; duplicate: boolean }> {
  const legs = nonZero(p.legs);
  if (legs.length === 0) return { id: '', duplicate: true };
  checkBalanced(legs);
  // Two requests posting the same event at the same moment wait for each other, so only one posts.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${p.reference}))`;
  const existing = await tx.ledgerPosting.findUnique({ where: { reference: p.reference }, select: { id: true } });
  if (existing) return { id: existing.id, duplicate: true };

  const wallets = new Map<string, Awaited<ReturnType<typeof ensureWallet>>>();
  for (const l of legs) if (l.wallet && !wallets.has(keyOf(l.wallet))) wallets.set(keyOf(l.wallet), await ensureWallet(tx, l.wallet));

  const posting = await tx.ledgerPosting.create({
    data: {
      reference: p.reference, kind: p.kind, description: p.description, sourceType: p.sourceType, sourceId: p.sourceId ?? null, orderId: p.orderId ?? null,
      createdById: p.actor.id, createdByRole: p.actor.role, reversesId: p.reversesId ?? null,
    },
  });
  // Balances change in a fixed order, so two postings never wait for each other in a circle.
  const ordered = [...legs].sort((a, b) => (a.wallet ? wallets.get(keyOf(a.wallet))!.id : '').localeCompare(b.wallet ? wallets.get(keyOf(b.wallet))!.id : ''));
  for (const l of ordered) {
    const w = l.wallet ? wallets.get(keyOf(l.wallet))! : null;
    await tx.ledgerLine.create({ data: { postingId: posting.id, walletId: w?.id ?? null, bucket: l.bucket ?? null, external: l.external ?? null, direction: l.direction, amount: fromCents(l.cents), memo: l.memo ?? null, vendorOrderId: l.vendorOrderId ?? null } });
    if (!w) continue;
    const delta = l.direction === 'CREDIT' ? l.cents : -l.cents;
    const col = COLUMN[l.bucket!];
    const negativeOk = MAY_GO_NEGATIVE[w.type].includes(l.bucket!);
    const amount = fromCents(delta);
    const rows = negativeOk
      ? await tx.$executeRawUnsafe(`UPDATE "wallets" SET "${col}" = "${col}" + $1::numeric, "updated_at" = NOW() WHERE "id" = $2::uuid`, amount, w.id)
      : await tx.$executeRawUnsafe(`UPDATE "wallets" SET "${col}" = "${col}" + $1::numeric, "updated_at" = NOW() WHERE "id" = $2::uuid AND "${col}" + $1::numeric >= 0`, amount, w.id);
    if (rows !== 1) throw conflict(w.type === 'CUSTOMER' ? 'There is not enough credit in the wallet for that.' : 'The balance is too low for that.');
  }
  return { id: posting.id, duplicate: false };
}

/** Reverses a posting: every line is flipped. The reversal has its own reference, so it too can only happen once. */
export async function reversePosting(tx: Tx, reference: string, actor: Actor, why: string) {
  const original = await tx.ledgerPosting.findUnique({ where: { reference }, include: { lines: true } });
  if (!original) return { id: '', duplicate: true };
  const wallets = await tx.wallet.findMany({ where: { id: { in: original.lines.map((l) => l.walletId).filter((x): x is string => !!x) } } });
  const ref = (id: string | null): WalletRef | undefined => { const w = wallets.find((x) => x.id === id); return w ? { type: w.type, ownerId: w.ownerId } : undefined; };
  return post(tx, {
    reference: `REVERSAL:${reference}`, kind: 'REVERSAL', description: `Reversal: ${why}`, sourceType: 'ADJUSTMENT', sourceId: original.id, orderId: original.orderId, actor, reversesId: original.id,
    legs: original.lines.map((l) => ({ wallet: ref(l.walletId), bucket: l.bucket ?? undefined, external: (l.external as External | null) ?? undefined, direction: l.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT', cents: toCents(l.amount), memo: l.memo ?? undefined, vendorOrderId: l.vendorOrderId })),
  });
}

/** What is left in a bucket for one parcel (for example the part of a vendor's share still pending). */
export async function bucketForParcel(tx: Tx, wallet: WalletRef, bucket: LedgerBucket, vendorOrderId: string): Promise<number> {
  const w = await tx.wallet.findUnique({ where: { ownerKey: keyOf(wallet) } });
  if (!w) return 0;
  const rows = await tx.$queryRaw<{ net: string | null }[]>`SELECT COALESCE(SUM(CASE WHEN "direction" = 'CREDIT' THEN "amount" ELSE -"amount" END), 0)::text AS net FROM "ledger_lines" WHERE "wallet_id" = ${w.id}::uuid AND "bucket" = ${bucket}::"LedgerBucket" AND "vendor_order_id" = ${vendorOrderId}::uuid`;
  return toCents(rows[0]?.net ?? 0);
}

export async function getWalletBalances(ref: WalletRef, client: Tx | typeof prisma = prisma) {
  const w = await client.wallet.findUnique({ where: { ownerKey: keyOf(ref) } });
  return { id: w?.id ?? null, type: ref.type, available: w ? toCents(w.available) : 0, pending: w ? toCents(w.pending) : 0, reserved: w ? toCents(w.reserved) : 0, topUpTotal: w ? toCents(w.topUpTotal) : 0 };
}

export const walletBalanceView = (b: Awaited<ReturnType<typeof getWalletBalances>>) => ({
  id: b.id, type: b.type, available: fromCents(b.available), pending: fromCents(b.pending), reserved: fromCents(b.reserved), topUpTotal: fromCents(b.topUpTotal), total: fromCents(b.available + b.pending + b.reserved),
});

export interface StatementQuery { bucket?: LedgerBucket; from?: Date; to?: Date; page?: number; pageSize?: number }

/** A wallet statement: each line with its date (South African time), what happened, money in or out and the running balance. */
export async function walletStatement(walletId: string | null, q: StatementQuery = {}) {
  const bucket = q.bucket ?? 'AVAILABLE';
  if (!walletId) return { bucket, openingBalance: 0, closingBalance: 0, total: 0, page: 1, pageSize: q.pageSize ?? 50, rows: [] as StatementRow[] };
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? 50;
  const where: Prisma.LedgerLineWhereInput = { walletId, bucket, ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}) };
  const opening = q.from ? await sumNet({ walletId, bucket, createdAt: { lt: q.from } }) : 0;
  const all = await prisma.ledgerLine.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { posting: { select: { description: true, kind: true, reference: true, orderId: true } } } });
  let run = opening;
  const full: StatementRow[] = all.map((l) => {
    const cents = toCents(l.amount);
    run += l.direction === 'CREDIT' ? cents : -cents;
    return {
      id: l.id, at: l.createdAt.toISOString(), atText: formatSaDateTime(l.createdAt), description: l.memo ? `${l.posting.description} (${l.memo})` : l.posting.description, kind: l.posting.kind,
      reference: l.posting.reference, in: l.direction === 'CREDIT' ? fromCents(cents) : 0, out: l.direction === 'DEBIT' ? fromCents(cents) : 0, balance: fromCents(run),
    };
  });
  const start = (page - 1) * pageSize;
  return { bucket, openingBalance: fromCents(opening), closingBalance: fromCents(run), total: full.length, page, pageSize, rows: full.slice(start, start + pageSize) };
}
export interface StatementRow { id: string; at: string; atText: string; description: string; kind: string; reference: string; in: number; out: number; balance: number }

async function sumNet(where: Prisma.LedgerLineWhereInput) {
  const [c, d] = await Promise.all([
    prisma.ledgerLine.aggregate({ where: { ...where, direction: 'CREDIT' }, _sum: { amount: true } }),
    prisma.ledgerLine.aggregate({ where: { ...where, direction: 'DEBIT' }, _sum: { amount: true } }),
  ]);
  return toCents(c._sum.amount ?? 0) - toCents(d._sum.amount ?? 0);
}
