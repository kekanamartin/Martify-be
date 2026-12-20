import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { getSettings } from '../../services/settings';
import { audit } from '../../services/audit';
import type { Request } from 'express';
import { hasRetainedRecords } from '../../jobs/delete-unused-accounts';
import { fromCents, toCents } from './pricing';

/**
 * POPIA tools: "download my data" and "delete my account".
 * Deleting follows the retention settings: an account with orders keeps the order, payment and
 * invoice records for retention.financial_records_years (tax law), with the person's contact
 * details removed from the order rows; everything else personal is deleted. An account
 * without orders is deleted completely.
 */

/** Everything Martify holds about the user, as one JSON document. */
export async function exportUserData(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: {
      roles: { include: { role: { select: { key: true, name: true } } } },
      customer: {
        include: {
          addresses: true,
          wishlist: { include: { product: { select: { slug: true, name: true } } } },
          cart: { include: { items: { include: { product: { select: { slug: true, name: true } } } } } },
          orders: {
            include: {
              subOrders: { include: { items: true, history: true, vendor: { select: { businessName: true } } } },
              payments: { select: { reference: true, status: true, amount: true, amountRefunded: true, createdAt: true } },
              refunds: { select: { reference: true, amount: true, status: true, reason: true, createdAt: true } },
              invoices: { select: { invoiceNumber: true, issuedAt: true } },
            },
          },
        },
      },
      reviews: true,
      supportTickets: { include: { messages: { select: { authorType: true, body: true, createdAt: true } } } },
      notifications: true,
      deletionRequests: true,
      sessions: { select: { createdAt: true, lastSeenAt: true, userAgent: true, ip: true, revokedAt: true } },
    },
  });
  const newsletter = await prisma.newsletterSubscriber.findUnique({ where: { email: user.email } });
  const cid = user.customer?.id ?? null;
  const wallet = cid ? await prisma.wallet.findUnique({ where: { ownerKey: `CUSTOMER:${cid}` } }) : null;
  const walletLines = wallet ? await prisma.ledgerLine.findMany({ where: { walletId: wallet.id }, orderBy: { createdAt: 'asc' }, include: { posting: { select: { description: true, reference: true, kind: true } } } }) : [];
  const topUps = cid ? await prisma.walletTopUp.findMany({ where: { customerId: cid }, select: { reference: true, amount: true, status: true, createdAt: true } }) : [];
  const disputes = cid ? await prisma.dispute.findMany({ where: { orderId: { in: (user.customer?.orders ?? []).map((o) => o.id) } }, select: { status: true, decisionNote: true, createdAt: true, decidedAt: true } }) : [];
  const { passwordHash: _p, ...profile } = user;
  return {
    exportedAt: new Date().toISOString(),
    note: 'Personal information Martify holds about you (POPIA section 23). Payment card details are never stored by Martify; PayFast processes them.',
    profile: { ...profile, customer: undefined, roles: user.roles.map((r) => r.role.name), sessions: undefined, reviews: undefined, supportTickets: undefined, notifications: undefined, deletionRequests: undefined },
    addresses: user.customer?.addresses ?? [],
    orders: user.customer?.orders ?? [],
    wishlist: user.customer?.wishlist.map((w) => ({ product: w.product.name, addedAt: w.createdAt })) ?? [],
    cart: user.customer?.cart?.items.map((i) => ({ product: i.product.name, quantity: i.quantity })) ?? [],
    reviews: user.reviews,
    supportTickets: user.supportTickets,
    notifications: user.notifications,
    signIns: user.sessions,
    newsletter,
    wallet: wallet ? { available: Number(wallet.available), reserved: Number(wallet.reserved), pending: Number(wallet.pending), statement: walletLines.map((l) => ({ at: l.createdAt, what: l.posting.description, reference: l.posting.reference, direction: l.direction === 'CREDIT' ? 'in' : 'out', amount: Number(l.amount) })) } : null,
    walletTopUps: topUps,
    disputes,
    deletionRequests: user.deletionRequests,
  };
}

/** Carries out a deletion request now. */
export async function processDeletion(requestId: string, req: Request | null = null) {
  const request = await prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: requestId } });
  if (request.status !== 'PENDING' || !request.userId) return request;
  const userId = request.userId;
  const s = await getSettings(['retention.financial_records_years']);
  const years = Number(s['retention.financial_records_years'] ?? 5);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { customer: { include: { _count: { select: { orders: true } } } } } });
  // Orders, payments, refunds and anything that moved money through the wallet must be kept for the retention years.
  const hasOrders = (user.customer?._count.orders ?? 0) > 0 || (await hasRetainedRecords(userId));
  const placeholderEmail = `deleted-${user.id}@deleted.martify.invalid`;
  let outcome: string;
  await prisma.$transaction(async (tx) => {
    await tx.newsletterSubscriber.deleteMany({ where: { email: user.email } });
    if (!hasOrders) {
      await tx.user.delete({ where: { id: userId } });
      outcome = 'Account and all personal information deleted (no orders to keep).';
    } else {
      const cid = user.customer!.id;
      await tx.customerAddress.deleteMany({ where: { customerId: cid } });
      await tx.cart.deleteMany({ where: { customerId: cid } });
      await tx.wishlistItem.deleteMany({ where: { customerId: cid } });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.supportTicket.deleteMany({ where: { userId } });
      await tx.userSession.deleteMany({ where: { userId } });
      await tx.otpCode.deleteMany({ where: { userId } });
      // Order rows keep only the town and province (needed for tax and sales reports).
      const orders = await tx.order.findMany({ where: { customerId: cid }, select: { id: true, shippingAddress: true } });
      for (const o of orders) {
        const a = (o.shippingAddress ?? null) as { city?: string; province?: string } | null;
        await tx.order.update({ where: { id: o.id }, data: { email: placeholderEmail, phone: null, shippingAddress: a ? { city: a.city ?? null, province: a.province ?? null, redacted: true } : undefined } });
      }
      await tx.user.update({
        where: { id: userId },
        data: {
          email: placeholderEmail, mobile: null, firstName: 'Deleted', lastName: 'customer', status: 'DISABLED',
          passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10),
          emailVerifiedAt: null, mobileVerifiedAt: null, marketingConsent: false, twoFactorEnabled: false,
        },
      });
      outcome = `Personal information deleted. Order, payment, invoice and wallet records are kept for ${years} years without contact details, as tax law requires.`;
    }
    await tx.dataDeletionRequest.update({ where: { id: requestId }, data: { status: 'COMPLETED', processedAt: new Date(), outcome, email: placeholderEmail } });
    await audit(req, 'privacy.account_deleted', 'user', userId, null, { requestId, hadOrders: hasOrders }, tx);
  });
  return prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: requestId } });
}

/** Daily job: carries out requests whose grace period has passed. */
export async function processDueDeletions(now = new Date()) {
  const due = await prisma.dataDeletionRequest.findMany({ where: { status: 'PENDING', processAfter: { lte: now } }, select: { id: true } });
  let done = 0;
  for (const d of due) {
    try {
      await processDeletion(d.id);
      done += 1;
    } catch (err) {
      logger.error({ err, requestId: d.id }, 'account deletion failed');
    }
  }
  return { processed: done };
}

/** What a customer must know before asking for deletion: wallet credit is not paid out as cash and goes with the account. */
export async function walletBeforeDeletion(userId: string) {
  const c = await prisma.customer.findUnique({ where: { userId } });
  if (!c) return { available: 0 };
  const w = await prisma.wallet.findUnique({ where: { ownerKey: `CUSTOMER:${c.id}` } });
  return { available: fromCents(toCents(w?.available ?? 0)) };
}
