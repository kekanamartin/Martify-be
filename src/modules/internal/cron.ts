import crypto from 'node:crypto';
import type { RequestHandler } from 'express';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { asyncHandler } from '../../lib/http';
import { AppError, notFound, unauthorized } from '../../lib/errors';
import { secureRouter } from '../../lib/router';
import { JOBS, jobByName, type JobDef } from '../../jobs/registry';

/**
 * Cron endpoints: one address per background job, for Vercel Cron (there is no worker on Vercel).
 *
 *   GET /api/v1/internal/cron/<job name>      header  Authorization: Bearer <CRON_SECRET>
 *
 * Vercel sends that header by itself when the CRON_SECRET setting exists. Without CRON_SECRET the endpoints answer 404,
 * so they cannot be reached by accident. Each run takes a lease in the job_locks table first: if the same job is already
 * running (or a copy was sent twice) the second call returns "skipped" and does nothing.
 */
export const cronRoutes = secureRouter('/internal/cron');

/** How long one run may keep the lease. A crashed run frees the job again after this time. */
export const LEASE_MS = 10 * 60_000;

const sameSecret = (given: string, expected: string) => {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

export const requireCronSecret: RequestHandler = (req, _res, next) => {
  if (!env.CRON_SECRET) return next(notFound('Page'));
  const header = req.get('authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!given || !sameSecret(given, env.CRON_SECRET)) return next(unauthorized('Invalid cron secret.'));
  next();
};

/** Takes the lease for a job. True when this caller now owns it, false when another run still holds it. */
export async function acquireLease(name: string, owner: string, now = new Date(), leaseMs = LEASE_MS): Promise<boolean> {
  const until = new Date(now.getTime() + leaseMs);
  // One statement: create the row, or take it over only if the old lease has run out. RETURNING is empty when somebody else holds it.
  const rows = await prisma.$queryRaw<{ name: string }[]>`
    INSERT INTO "job_locks" ("name", "locked_until", "locked_by", "last_started_at")
    VALUES (${name}, ${until}, ${owner}, ${now})
    ON CONFLICT ("name") DO UPDATE
      SET "locked_until" = EXCLUDED."locked_until", "locked_by" = EXCLUDED."locked_by", "last_started_at" = EXCLUDED."last_started_at"
      WHERE "job_locks"."locked_until" < ${now}
    RETURNING "name"`;
  return rows.length > 0;
}

export async function releaseLease(name: string, owner: string, result: { ok: boolean; error?: string; ms: number }) {
  await prisma.$executeRaw`
    UPDATE "job_locks"
    SET "locked_until" = ${new Date(0)}, "last_finished_at" = ${new Date()}, "last_status" = ${result.ok ? 'ok' : 'failed'},
        "last_error" = ${result.error ? result.error.slice(0, 500) : null}, "last_duration_ms" = ${result.ms}
    WHERE "name" = ${name} AND "locked_by" = ${owner}`;
}

export type CronOutcome = { job: string; status: 'ok' | 'skipped' | 'failed'; ms: number; result?: unknown; error?: string };

/** Runs one job under its lease. Never throws: the outcome says what happened. */
export async function runJobOnce(job: JobDef): Promise<CronOutcome> {
  const owner = crypto.randomUUID();
  const started = Date.now();
  if (!(await acquireLease(job.name, owner))) return { job: job.name, status: 'skipped', ms: 0 };
  try {
    const result = await job.run();
    const ms = Date.now() - started;
    await releaseLease(job.name, owner, { ok: true, ms });
    logger.info({ job: job.name, ms }, 'cron job finished');
    return { job: job.name, status: 'ok', ms, result };
  } catch (err) {
    const ms = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    await releaseLease(job.name, owner, { ok: false, error: message, ms }).catch(() => undefined);
    logger.error({ err, job: job.name }, 'cron job failed');
    return { job: job.name, status: 'failed', ms, error: message };
  }
}

/** The list of jobs and when each last ran (handy for a quick look with the same secret). */
cronRoutes.get('/', 'public', requireCronSecret, asyncHandler(async (_req, res) => {
  const rows = await prisma.jobLock.findMany();
  res.json({ jobs: JOBS.map((j) => ({ name: j.name, what: j.what, vercelCron: j.vercelCron, needsPaidVercelPlan: j.needsPaidVercelPlan, last: rows.find((r) => r.name === j.name) ?? null })) });
}));

cronRoutes.get('/:job', 'public', requireCronSecret, asyncHandler(async (req, res) => {
  const job = jobByName(String(req.params.job));
  if (!job) throw notFound('Job');
  const out = await runJobOnce(job);
  if (out.status === 'failed') throw new AppError(500, `Job ${job.name} failed.`, 'job_failed', { ms: out.ms });
  res.json(out);
}));
