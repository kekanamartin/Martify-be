import { queue } from '../services/queue';
import { DELETE_UNUSED_ACCOUNTS, deleteUnusedAccounts } from './delete-unused-accounts';
import { expireUnpaidOrders } from '../modules/commerce/orders';
import { processDueDeletions } from '../modules/commerce/privacy';

export const EXPIRE_UNPAID_ORDERS = 'orders.expire-unpaid';
export const PROCESS_DELETIONS = 'privacy.process-deletions';

/**
 * Registers every background job and its schedule. Later modules add theirs here:
 * collection reminders (Module 3), weekly payouts and reconciliation (Module 4).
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
  return queue;
}
