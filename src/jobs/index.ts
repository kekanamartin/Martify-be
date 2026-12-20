import { queue } from '../services/queue';
import { DELETE_UNUSED_ACCOUNTS, deleteUnusedAccounts } from './delete-unused-accounts';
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

/**
 * Registers every background job and its schedule. Later modules add theirs here:
 * collection reminders and delivery task retries (Module 3), weekly payouts and reconciliation (Module 4).
 */
export async function startJobs() {
  await queue.start();
  await queue.register(DELETE_UNUSED_ACCOUNTS, async () => deleteUnusedAccounts());
  // Every day at 02:30 South African time.
  await queue.schedule(DELETE_UNUSED_ACCOUNTS, '30 2 * * *');
  // Releases stock held by orders that were not paid in time (checkout.reservation_minutes).
  await queue.register(EXPIRE_UNPAID_ORDERS, async () => expireUnpaidOrders());
  await queue.schedule(EXPIRE_UNPAID_ORDERS, '* * * * *');
  // Carries out delete-my-account requests once their grace period (retention.deletion_grace_days) has passed.
  await queue.register(PROCESS_DELETIONS, async () => processDueDeletions());
  await queue.schedule(PROCESS_DELETIONS, '45 2 * * *');
  // Retail Point collection reminders (day 1, 4 and 6 by default) and flagging parcels whose holding time has ended.
  await queue.register(RETAIL_POINT_REMINDERS, async () => runRetailPointJobs());
  await queue.schedule(RETAIL_POINT_REMINDERS, '5 * * * *');
  // Delivery tasks that could not be created earlier (for example Shipday was unreachable) are tried again.
  await queue.register(RETRY_DELIVERY_TASKS, async () => retryMissingTasks());
  await queue.schedule(RETRY_DELIVERY_TASKS, '*/5 * * * *');
  // Module 4A: commission for delivered parcels, then pending money becomes available after payout.clearance_days (every hour).
  await queue.register(FINANCE_RELEASE, async () => { await catchUpCommissions(); return releaseDueFunds(); });
  await queue.schedule(FINANCE_RELEASE, '10 * * * *');
  // Weekly payout run: checked every morning, created on the day set in Settings (payout.run_weekday). Finance reviews and approves it.
  await queue.register(FINANCE_PAYOUT, async () => weeklyPayoutJob());
  await queue.schedule(FINANCE_PAYOUT, '0 6 * * *');
  // Every night the ledger is checked against the wallets, payments and refunds.
  await queue.register(FINANCE_RECONCILE, async () => { await runReconciliation(); });
  await queue.schedule(FINANCE_RECONCILE, '30 3 * * *');
  return queue;
}
