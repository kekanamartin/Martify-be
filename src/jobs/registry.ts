import { DELETE_UNUSED_ACCOUNTS, deleteUnusedAccounts } from './delete-unused-accounts';

export { DELETE_UNUSED_ACCOUNTS };
import { expireUnpaidOrders } from '../modules/commerce/orders';
import { processDueDeletions } from '../modules/commerce/privacy';
import { runRetailPointJobs } from '../modules/logistics/retailpoint';
import { retryMissingTasks } from '../modules/logistics/shipments';
import { releaseDueFunds } from '../modules/finance/postings';
import { weeklyPayoutJob } from '../modules/finance/settlements';
import { runReconciliation } from '../modules/finance/reconcile';
import { catchUpCommissions } from '../modules/finance/events';

export const EXPIRE_UNPAID_ORDERS = 'orders.expire-unpaid';
export const PROCESS_DELETIONS = 'privacy.process-deletions';
export const RETAIL_POINT_REMINDERS = 'retailpoint.reminders';
export const RETRY_DELIVERY_TASKS = 'logistics.retry-tasks';
export const FINANCE_RELEASE = 'finance.release-funds';
export const FINANCE_PAYOUT = 'finance.weekly-payout';
export const FINANCE_RECONCILE = 'finance.reconcile';

export interface JobDef {
  /** Also the last part of the cron address: /api/v1/internal/cron/<name>. */
  name: string;
  /** Schedule in South African time (Africa/Johannesburg), used by pg-boss on a computer or server that runs a worker. */
  cron: string;
  /** The same schedule in UTC for Vercel Cron (South Africa is UTC+2 all year, no daylight saving). Keep it in step with `cron`. */
  vercelCron: string;
  /** Vercel's free (Hobby) plan only allows a job to run once a day; anything more often needs a paid plan. */
  needsPaidVercelPlan: boolean;
  what: string;
  run: () => Promise<unknown>;
}

/**
 * Every background job, in one place. Two things run them:
 *  - pg-boss (src/jobs/index.ts) on a computer or server: development, Docker, a normal host.
 *  - Vercel Cron, which calls GET /api/v1/internal/cron/<name> (src/modules/internal/cron.ts); there is no worker on Vercel.
 * Each job can safely run twice in a row, and the cron address also takes a database lock so two runs never overlap.
 */
export const JOBS: JobDef[] = [
  { name: DELETE_UNUSED_ACCOUNTS, cron: '30 2 * * *', vercelCron: '30 0 * * *', needsPaidVercelPlan: false, what: 'Accounts never used (dry run unless switched off in Settings)', run: () => deleteUnusedAccounts() },
  // Releases stock held by orders that were not paid in time (checkout.reservation_minutes).
  { name: EXPIRE_UNPAID_ORDERS, cron: '* * * * *', vercelCron: '* * * * *', needsPaidVercelPlan: true, what: 'Cancel unpaid orders and release their stock', run: () => expireUnpaidOrders() },
  // Carries out delete-my-account requests once their grace period (retention.deletion_grace_days) has passed.
  { name: PROCESS_DELETIONS, cron: '45 2 * * *', vercelCron: '45 0 * * *', needsPaidVercelPlan: false, what: 'Carry out account deletion requests', run: () => processDueDeletions() },
  // Retail Point collection reminders (day 1, 4 and 6 by default) and flagging parcels whose holding time has ended.
  { name: RETAIL_POINT_REMINDERS, cron: '5 * * * *', vercelCron: '5 * * * *', needsPaidVercelPlan: true, what: 'Retail Point collection reminders and expired holds', run: () => runRetailPointJobs() },
  // Delivery tasks that could not be created earlier (for example Shipday was unreachable) are tried again.
  { name: RETRY_DELIVERY_TASKS, cron: '*/5 * * * *', vercelCron: '*/5 * * * *', needsPaidVercelPlan: true, what: 'Retry delivery tasks that never reached Shipday', run: () => retryMissingTasks() },
  // Module 4A: commission for delivered parcels, then pending money becomes available after payout.clearance_days (every hour).
  { name: FINANCE_RELEASE, cron: '10 * * * *', vercelCron: '10 * * * *', needsPaidVercelPlan: true, what: 'Commission catch-up and release of due funds', run: async () => { await catchUpCommissions(); return releaseDueFunds(); } },
  // Weekly payout run: checked every morning (06:00 SAST), created on the day set in Settings (payout.run_weekday). Finance reviews and approves it.
  { name: FINANCE_PAYOUT, cron: '0 6 * * *', vercelCron: '0 4 * * *', needsPaidVercelPlan: false, what: 'Create the weekly payout run (draft)', run: () => weeklyPayoutJob() },
  // Every night the ledger is checked against the wallets, payments and refunds.
  { name: FINANCE_RECONCILE, cron: '30 3 * * *', vercelCron: '30 1 * * *', needsPaidVercelPlan: false, what: 'Nightly ledger reconciliation', run: async () => { await runReconciliation(); } },
];

export const jobByName = (name: string) => JOBS.find((j) => j.name === name);
