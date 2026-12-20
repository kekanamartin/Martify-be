import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getSettings } from '../services/settings';
import { audit } from '../services/audit';

export const DELETE_UNUSED_ACCOUNTS = 'accounts.delete-unused';

/**
 * Retention rule: accounts opened but never used are deleted after the period in settings (default 6 months).
 * "Never used" means a customer-only account that has never signed in after registering and has nothing that must be kept:
 * no order, and nothing that moved money (wallet entries, top-ups).
 *
 * Order and financial records are kept for 5 years (settings.retention.financial_records_years) and the database refuses to
 * delete them earlier.
 *
 * Dry run: with "retention.unused_accounts_dry_run" switched on (the default) the job only writes down what it WOULD remove.
 * Every run, dry or real, is saved in retention_runs with the accounts listed (email addresses masked).
 */
export async function hasRetainedRecords(userId: string): Promise<boolean> {
  const customer = await prisma.customer.findUnique({ where: { userId }, select: { id: true } });
  if (!customer) return false;
  const [orders, topUps, wallet] = await Promise.all([
    prisma.order.count({ where: { customerId: customer.id } }),
    prisma.walletTopUp.count({ where: { customerId: customer.id } }),
    prisma.wallet.findUnique({ where: { ownerKey: `CUSTOMER:${customer.id}` }, select: { id: true } }),
  ]);
  if (orders > 0 || topUps > 0) return true;
  return wallet ? (await prisma.ledgerLine.count({ where: { walletId: wallet.id } })) > 0 : false;
}

/** a***@example.com: enough to recognise a record, not enough to contact the person. */
export const maskEmail = (email: string) => {
  const [name, domain] = email.split('@');
  return `${(name ?? '').slice(0, 1)}***@${domain ?? ''}`;
};

export async function deleteUnusedAccounts(now = new Date(), opts: { dryRun?: boolean } = {}) {
  const s = await getSettings(['retention.unused_account_months', 'retention.unused_accounts_dry_run']);
  const months = Number(s['retention.unused_account_months'] ?? 6);
  const dryRun = opts.dryRun ?? (s['retention.unused_accounts_dry_run'] !== false);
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
    orderBy: { createdAt: 'asc' },
  });

  const items: { userId: string; email: string; createdAt: string; action: 'would_remove' | 'removed' | 'kept'; why?: string }[] = [];
  let deleted = 0;
  for (const u of candidates) {
    const base = { userId: u.id, email: maskEmail(u.email), createdAt: u.createdAt.toISOString() };
    if (await hasRetainedRecords(u.id)) { items.push({ ...base, action: 'kept', why: 'Has orders or wallet records that must be kept.' }); continue; }
    if (dryRun) { items.push({ ...base, action: 'would_remove' }); continue; }
    try {
      await prisma.$transaction(async (tx) => {
        await tx.user.delete({ where: { id: u.id } });
        // Keep a trace of the deletion without keeping the personal data.
        await audit(null, 'account.delete_unused', 'user', u.id, { createdAt: u.createdAt }, null, tx);
      });
      deleted += 1;
      items.push({ ...base, action: 'removed' });
    } catch (err) {
      logger.error({ err, userId: u.id }, 'could not delete a never-used account');
      items.push({ ...base, action: 'kept', why: 'The delete failed and was logged.' });
    }
  }
  const run = await prisma.retentionRun.create({ data: { job: DELETE_UNUSED_ACCOUNTS, dryRun, cutoff, found: candidates.length, removed: deleted, items } });
  logger.info({ found: candidates.length, deleted, dryRun, cutoff, runId: run.id }, 'never-used account clean-up finished');
  return { deleted, cutoff, dryRun, found: candidates.length, runId: run.id, items };
}
