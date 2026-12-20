import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { email } from './email';
import { sms } from './sms';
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
      create: { key: t.key, name: t.name, description: t.description, subject: t.subject, body: t.body, sendEmail: t.sendEmail ?? true, sendInApp: t.sendInApp ?? true, sendSms: !!t.sms, smsBody: t.sms ?? null, variables: t.variables },
    });
  }
}

/** Declared variables that arrive empty (and are not marked optional on the template). */
export function emptyVariables(key: string, vars: Record<string, unknown>): string[] {
  const def = TEMPLATE_DEFAULTS.find((t) => t.key === key);
  if (!def) return [];
  return def.variables.filter((v) => !(def.optional ?? []).includes(v) && (vars[v] == null || String(vars[v]).trim() === ''));
}

/** Problems seen while running under the test runner, so a test can assert that no template got an empty variable. */
export const notifyProblems: string[] = [];

export interface NotifyTarget {
  userId?: string | null;
  email?: string | null;
  /** Mobile number for templates that also go out by SMS. */
  mobile?: string | null;
}

/**
 * Sends a templated message by email (existing mail driver) and/or adds it to the user's
 * notification list. Never throws: a failed email must not undo an order change.
 */
export async function notify(key: string, target: NotifyTarget, vars: Record<string, unknown>, link?: string) {
  try {
    const t = await prisma.notificationTemplate.findUnique({ where: { key } });
    const empty = emptyVariables(key, vars);
    if (empty.length) {
      logger.warn({ key, empty }, 'notification variables arrived empty');
      if (process.env.VITEST) notifyProblems.push(`${key}: ${empty.join(', ')}`);
    }
    if (!t || !t.active) return;
    const subject = render(t.subject, vars);
    const body = render(t.body, vars);
    if (t.sendInApp && target.userId) {
      await prisma.notification.create({ data: { userId: target.userId, templateKey: key, title: subject, body, link: link ?? null } });
    }
    if (t.sendEmail && target.email) await email.send({ to: target.email, subject, text: body });
    if (t.sendSms && t.smsBody && target.mobile) await sms.send(target.mobile, render(t.smsBody, vars));
  } catch (err) {
    logger.error({ err, key }, 'notification failed');
  }
}
