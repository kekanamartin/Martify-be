import { logger } from './lib/logger';
import { prisma } from './lib/prisma';
import { startJobs } from './jobs';

/** Separate background worker process (use with RUN_WORKER_IN_API=false in staging and production). */
async function main() {
  await prisma.$connect();
  const jobs = await startJobs();
  logger.info('Martify worker started');
  const stop = async () => {
    await jobs.stop();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled promise rejection'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  process.exit(1);
});

main().catch((err) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
