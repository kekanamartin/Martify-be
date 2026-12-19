import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { email } from './email';
import { TEMPLATE_DEFAULTS } from './notification-defaults';
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient | typeof prisma;

/** Replaces {{name}} placeholders; unknown ones become empty. */
export function render(text: string, vars: Record<string, unknown>) {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => (vars[k] == null ? '' : String(vars[k])));
}

/** Inserts missing templates (never overwrites an admin's edits). */
export async function ensureTemplates(tx: Tx = prisma) {
  for (const t of TEMPLATE_DEFAULTS) {
    await tx.notificationTemplate.upsert({
      where: { key: t.key },
      update: { name: t.name, description: t.description, variables: t.variables },
      create: { key: t.key, name: t.name, description: t.description, subject: t.subject, body: t.body, sendEmail: t.sendEmail ?? true, sendInApp: t.sendInApp ?? true, variables: t.variables },
    });
  }
}

export interface NotifyTarget {
  userId?: string | null;
  email?: string | null;
}

/**
 * Sends a templated message by email (existing mail driver) and/or adds it to the user's
 * notification list. Never throws: a failed email must not undo an order change.
 */
export async function notify(key: string, target: NotifyTarget, vars: Record<string, unknown>, link?: string) {
  try {
    const t = await prisma.notificationTemplate.findUnique({ where: { key } });
    if (!t || !t.active) return;
    const subject = render(t.subject, vars);
    const body = render(t.body, vars);
    if (t.sendInApp && target.userId) {
      await prisma.notification.create({ data: { userId: target.userId, templateKey: key, title: subject, body, link: link ?? null } });
    }
    if (t.sendEmail && target.email) await email.send({ to: target.email, subject, text: body });
  } catch (err) {
    logger.error({ err, key }, 'notification failed');
  }
}
