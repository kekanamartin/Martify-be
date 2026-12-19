import crypto from 'node:crypto';
import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { forbidden } from '../../lib/errors';

export type Tx = Prisma.TransactionClient;

/** Who changed something: a signed-in user with a role, or the system (jobs, PayFast). */
export interface Actor {
  id: string | null;
  role: 'SYSTEM' | 'CUSTOMER' | 'VENDOR' | 'ADMIN' | 'PAYFAST';
  email?: string | null;
}

export const SYSTEM: Actor = { id: null, role: 'SYSTEM' };
export const PAYFAST: Actor = { id: null, role: 'PAYFAST' };

export const actorFrom = (req: Request, role: Actor['role']): Actor => ({ id: req.user?.id ?? null, role, email: req.user?.email ?? null });

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const randomToken = (len: number) => Array.from(crypto.randomBytes(len), (b) => ALPHABET[b % ALPHABET.length]).join('');

/** e.g. MTF-26-7KQ2M9 (year + 6 random characters; unique index guards collisions). */
export const newOrderNumber = () => `MTF-${String(new Date().getFullYear()).slice(-2)}-${randomToken(6)}`;
/** Unique parcel tracking number, e.g. MTR8K2Q7Z4P9X. */
export const newTrackingNumber = () => `MTR${randomToken(10)}`;
export const newPaymentReference = () => `PAY-${randomToken(12)}`;
export const newRefundReference = () => `RFD-${randomToken(10)}`;
export const newTicketReference = () => `TKT-${randomToken(6)}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID.test(v);

/** Products are addressed by slug (storefront id) or uuid. */
export const productWhere = (idOrSlug: string) => (isUuid(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug });

/** The signed-in user's customer record (created on first use). */
export async function customerFor(userId: string) {
  return prisma.customer.upsert({ where: { userId }, update: {}, create: { userId } });
}

/** The vendor owned by the signed-in user (vendors only ever reach their own records through this). */
export async function vendorFor(req: Request) {
  const v = await prisma.vendor.findFirst({ where: { ownerUserId: req.user!.id } });
  if (!v) throw forbidden('This account is not linked to a vendor.');
  return v;
}

export const rand = (n: unknown) => `R${Number(n ?? 0).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/\u00a0/g, ' ')}`;

/** Parses ?from=YYYY-MM-DD&to=YYYY-MM-DD into an inclusive date range (to = end of that day, SAST-agnostic UTC). */
export function dateRange(from?: string, to?: string) {
  const range: { gte?: Date; lte?: Date } = {};
  if (from) range.gte = new Date(`${from}T00:00:00.000Z`);
  if (to) range.lte = new Date(`${to}T23:59:59.999Z`);
  return Object.keys(range).length ? range : undefined;
}

export const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** True once the order has been paid (also after part or all of it was refunded). */
export const wasPaid = (state: string) => state === 'PAID' || state === 'PARTIALLY_REFUNDED' || state === 'REFUNDED';
