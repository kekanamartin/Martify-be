import PgBoss from 'pg-boss';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';

/**
 * Background job queue. pg-boss keeps jobs in the same PostgreSQL database (schema
 * "pgboss"), so no extra service is needed. Used for scheduled clean-up now and for
 * reminders, payouts and reconciliation in later modules.
 */
export type JobHandler = (data: Record<string, unknown>) => Promise<unknown>;

export interface JobQueue {
  start(): Promise<void>;
  stop(): Promise<void>;
  register(name: string, handler: JobHandler): Promise<void>;
  enqueue(name: string, data?: Record<string, unknown>): Promise<void>;
  /** Cron in Africa/Johannesburg time. */
  schedule(name: string, cron: string, data?: Record<string, unknown>): Promise<void>;
}

export class PgBossQueue implements JobQueue {
  private boss = new PgBoss({ connectionString: env.DATABASE_URL.replace(/\?schema=\w+/, '') });

  async start() {
    this.boss.on('error', (err) => logger.error({ err }, 'job queue error'));
    await this.boss.start();
  }
  async stop() {
    await this.boss.stop({ graceful: true });
  }
  async register(name: string, handler: JobHandler) {
    await this.boss.createQueue(name);
    await this.boss.work(name, async (jobs) => {
      for (const job of jobs) {
        logger.info({ job: name, id: job.id }, 'job started');
        await handler((job.data ?? {}) as Record<string, unknown>);
      }
    });
  }
  async enqueue(name: string, data: Record<string, unknown> = {}) {
    await this.boss.send(name, data);
  }
  async schedule(name: string, cron: string, data: Record<string, unknown> = {}) {
    await this.boss.createQueue(name);
    await this.boss.schedule(name, cron, data, { tz: 'Africa/Johannesburg' });
  }
}

/** Runs jobs immediately in-process (tests and simple local runs). Schedules are recorded only. */
export class InlineQueue implements JobQueue {
  handlers = new Map<string, JobHandler>();
  schedules = new Map<string, string>();
  async start() {}
  async stop() {}
  async register(name: string, handler: JobHandler) {
    this.handlers.set(name, handler);
  }
  async enqueue(name: string, data: Record<string, unknown> = {}) {
    await this.handlers.get(name)?.(data);
  }
  async schedule(name: string, cron: string) {
    this.schedules.set(name, cron);
  }
}

export const queue: JobQueue = env.QUEUE_DRIVER === 'inline' ? new InlineQueue() : new PgBossQueue();
