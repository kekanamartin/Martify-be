import crypto from 'node:crypto';
import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';

/**
 * Rate-limit counters kept in PostgreSQL, so every server instance counts the same attempts. The default in-memory counters
 * are per instance: on Vercel (a new instance for almost every request) a sign-in limit would never be reached.
 * Used for the sign-in, code, reset, checkout and similar limits when RATE_LIMIT_STORE=postgres (the default on Vercel).
 */
export class PgRateLimitStore implements Store {
  private windowMs = 60_000;
  private readonly keyPrefix: string;
  /** A database problem must not lock everybody out: the request is let through and the problem is logged. */
  localKeys = false;

  constructor(name: string) {
    this.keyPrefix = crypto.createHash('sha1').update(name).digest('hex').slice(0, 8);
  }

  init(options: Options) {
    this.windowMs = options.windowMs;
  }

  private k(key: string) {
    return `${this.keyPrefix}:${key}`.slice(0, 250);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const now = new Date();
    const resetAt = new Date(now.getTime() + this.windowMs);
    try {
      const rows = await prisma.$queryRaw<{ hits: number; reset_at: Date }[]>`
        INSERT INTO "rate_limit_hits" ("key", "hits", "reset_at") VALUES (${this.k(key)}, 1, ${resetAt})
        ON CONFLICT ("key") DO UPDATE SET
          "hits" = CASE WHEN "rate_limit_hits"."reset_at" <= ${now} THEN 1 ELSE "rate_limit_hits"."hits" + 1 END,
          "reset_at" = CASE WHEN "rate_limit_hits"."reset_at" <= ${now} THEN EXCLUDED."reset_at" ELSE "rate_limit_hits"."reset_at" END
        RETURNING "hits", "reset_at"`;
      // Now and then, remove counters whose window ended more than an hour ago.
      if (Math.random() < 0.01) {
        void prisma.$executeRaw`DELETE FROM "rate_limit_hits" WHERE "reset_at" < ${new Date(now.getTime() - 3_600_000)}`.catch(() => undefined);
      }
      return { totalHits: Number(rows[0].hits), resetTime: rows[0].reset_at };
    } catch (err) {
      logger.error({ err }, 'rate limit store unavailable; request allowed');
      return { totalHits: 1, resetTime: resetAt };
    }
  }

  async decrement(key: string) {
    await prisma.$executeRaw`UPDATE "rate_limit_hits" SET "hits" = GREATEST("hits" - 1, 0) WHERE "key" = ${this.k(key)}`.catch(() => undefined);
  }

  async resetKey(key: string) {
    await prisma.$executeRaw`DELETE FROM "rate_limit_hits" WHERE "key" = ${this.k(key)}`.catch(() => undefined);
  }
}
