import { queue } from '../services/queue';
import { DELETE_UNUSED_ACCOUNTS, deleteUnusedAccounts } from './delete-unused-accounts';
import { expireUnpaidOrders } from '../modules/commerce/orders';
import { processDueDeletions } from '../modules/commerce/privacy';
import { runRetailPointJobs } from '../modules/logistics/retailpoint';
import { retryMissingTasks } from '../modules/logistics/shipments';

export const EXPIRE_UNPAID_ORDERS = 'orders.expire-unpaid';
export const PROCESS_DELETIONS = 'privacy.process-deletions';
export const RETAIL_POINT_REMINDERS = 'retailpoint.reminders';
export const RETRY_DELIVERY_TASKS = 'logistics.retry-tasks';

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
  return queue;
}
