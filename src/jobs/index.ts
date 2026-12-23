import { queue } from '../services/queue';
import { JOBS } from './registry';

export * from './registry';

/**
 * Registers every background job and its schedule with the job queue (pg-boss), for a computer or server that runs a worker:
 * development, Docker, a normal host. On Vercel there is no worker; Vercel Cron calls the cron addresses instead (see registry.ts).
 */
export async function startJobs() {
  await queue.start();
  for (const job of JOBS) {
    await queue.register(job.name, async () => job.run());
    await queue.schedule(job.name, job.cron);
  }
  return queue;
}
