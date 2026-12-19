import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';

type Tx = Prisma.TransactionClient | typeof prisma;

const clean = (v: unknown) => (v === undefined ? undefined : (JSON.parse(JSON.stringify(v, (k, val) => (/password|accountNumber|codeHash/i.test(k) ? '[redacted]' : val))) as Prisma.InputJsonValue));

/**
 * Records an administrative action (who, what, when, before/after).
 * Pass the transaction client so the log is written with the change, or not at all.
 */
export async function audit(
  req: Request | null,
  action: string,
  entityType: string,
  entityId: string | null,
  before?: unknown,
  after?: unknown,
  tx: Tx = prisma,
) {
  await tx.auditLog.create({
    data: {
      actorId: req?.user?.id ?? null,
      actorEmail: req?.user?.email ?? 'system',
      actorRoles: req?.user?.roles ?? ['SYSTEM'],
      action,
      entityType,
      entityId,
      before: clean(before),
      after: clean(after),
      ip: req?.ip ?? null,
      userAgent: req?.get('user-agent') ?? null,
    },
  });
}
