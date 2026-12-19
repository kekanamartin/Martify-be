import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getSettings } from '../services/settings';
import { audit } from '../services/audit';

export const DELETE_UNUSED_ACCOUNTS = 'accounts.delete-unused';

/**
 * Retention rule: accounts opened but never used are deleted after the period in
 * settings (default 6 months). "Never used" means a customer-only account that has
 * never signed in after registering and has nothing that must be kept.
 *
 * Order and financial records are kept for 5 years (settings.retention.financial_records_years).
 * Module 2 adds orders: extend `hasRetainedRecords` so an account with any order,
 * payment, invoice or wallet entry is never deleted by this job.
 */
export async function hasRetainedRecords(userId: string): Promise<boolean> {
  const orders = await prisma.order.count({ where: { customer: { userId } } });
  return orders > 0;
}

export async function deleteUnusedAccounts(now = new Date()) {
  const s = await getSettings(['retention.unused_account_months']);
  const months = Number(s['retention.unused_account_months'] ?? 6);
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - months);

  const candidates = await prisma.user.findMany({
    where: {
      createdAt: { lt: cutoff },
      lastLoginAt: null,
      customer: { isNot: null },
      // Only plain customers: never staff, vendors or delivery partners.
      roles: { every: { role: { key: 'CUSTOMER' } } },
      vendorsOwned: { none: {} },
    },
    select: { id: true, email: true, createdAt: true },
  });

  let deleted = 0;
  for (const u of candidates) {
    if (await hasRetainedRecords(u.id)) continue;
    await prisma.$transaction(async (tx) => {
      await tx.user.delete({ where: { id: u.id } });
      // Keep a trace of the deletion without keeping the personal data.
      await audit(null, 'account.delete_unused', 'user', u.id, { createdAt: u.createdAt }, null, tx);
    });
    deleted += 1;
  }
  logger.info({ deleted, cutoff }, 'never-used account clean-up finished');
  return { deleted, cutoff };
}
