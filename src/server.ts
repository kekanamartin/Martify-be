import { env } from './config/env';
import { logger } from './lib/logger';
import { prisma } from './lib/prisma';
import { createApp } from './app';
import { startJobs } from './jobs';
import type { JobQueue } from './services/queue';

async function main() {
  await prisma.$connect();
  const app = createApp();
  let jobs: JobQueue | null = null;
  if (env.RUN_WORKER_IN_API) jobs = await startJobs();
  const server = app.listen(env.PORT, () => logger.info(`Martify API listening on http://localhost:${env.PORT}/api/v1`));

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    server.close();
    await jobs?.stop().catch(() => undefined);
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Nothing that goes wrong may disappear: log it with the full error before the process decides what to do.
process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled promise rejection'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  process.exit(1);
});

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
