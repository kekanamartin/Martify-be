import { perm } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { formatSaDateTime } from '../../lib/datetime';
import { audit } from '../../services/audit';
import { getSettings } from '../../services/settings';
import { deleteUnusedAccounts } from '../../jobs/delete-unused-accounts';
import { adminRouter as r } from './router';

/** Data retention: the rules in force, a preview of the never-used-accounts clean-up, and the log of every run. */
r.get('/privacy/retention', perm('privacy.manage'), asyncHandler(async (_req, res) => {
  const s = await getSettings(['retention.unused_account_months', 'retention.financial_records_years', 'retention.unused_accounts_dry_run', 'retention.deletion_grace_days']);
  const [runs, oldest] = await Promise.all([
    prisma.retentionRun.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
    prisma.order.findFirst({ orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  res.json({
    rules: {
      unusedAccountMonths: Number(s['retention.unused_account_months'] ?? 6), financialRecordYears: Number(s['retention.financial_records_years'] ?? 5),
      dryRun: s['retention.unused_accounts_dry_run'] !== false, deletionGraceDays: Number(s['retention.deletion_grace_days'] ?? 7),
    },
    oldestOrderAt: oldest ? formatSaDateTime(oldest.createdAt) : null,
    runs: runs.map((x) => ({ id: x.id, dryRun: x.dryRun, found: x.found, removed: x.removed, cutoff: formatSaDateTime(x.cutoff), at: formatSaDateTime(x.createdAt), items: x.items })),
  });
}));

/** Always a dry run from the screen: it lists what the nightly job would remove and removes nothing. */
r.post('/privacy/unused-accounts/preview', perm('privacy.manage'), asyncHandler(async (req, res) => {
  const out = await deleteUnusedAccounts(new Date(), { dryRun: true });
  await audit(req, 'privacy.unused_accounts_preview', 'retention_run', out.runId, undefined, { found: out.found });
  res.status(201).json({ id: out.runId, found: out.found, items: out.items });
}));
