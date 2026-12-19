import { queue } from '../services/queue';
import { DELETE_UNUSED_ACCOUNTS, deleteUnusedAccounts } from './delete-unused-accounts';

/**
 * Registers every background job and its schedule. Later modules add theirs here:
 * collection reminders (Module 3), weekly payouts and reconciliation (Module 4).
 */
export async function startJobs() {
  await queue.start();
  await queue.register(DELETE_UNUSED_ACCOUNTS, async () => deleteUnusedAccounts());
  // Every day at 02:30 South African time.
  await queue.schedule(DELETE_UNUSED_ACCOUNTS, '30 2 * * *');
  return queue;
}
