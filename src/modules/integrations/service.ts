import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';

/** What an API client may be allowed to do. Only these names are accepted. */
export const API_SCOPES = ['orders:read', 'inventory:write', 'shipments:write', 'reports:read'] as const;

const SECRET_KEY = /token|secret|passphrase|signature|password|authorization|api[_-]?key|merchant_key/i;

/** Removes anything that looks like a secret before a payload is stored or shown. */
export function redact(value: unknown, depth = 0): unknown {
  if (value == null || depth > 6) return value ?? null;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 80).map(([k, v]) => [k, SECRET_KEY.test(k) ? '[hidden]' : redact(v, depth + 1)]));
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

/** First 2 and last 4 characters only: enough to recognise a key, not enough to use it. */
export const maskKey = (v?: string | null) => (!v ? null : v.length <= 8 ? '••••' : `${v.slice(0, 2)}••••${v.slice(-4)}`);

export interface LogInput { provider: string; direction?: 'IN' | 'OUT'; event: string; status: 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'REJECTED' | 'FAILED'; reference?: string | null; payload?: unknown; detail?: string | null }

/** Writes an integration log entry. Never throws: logging must not break the webhook itself. */
export async function logIntegration(i: LogInput) {
  try {
    return await prisma.integrationLog.create({
      data: { provider: i.provider, direction: i.direction ?? 'IN', event: i.event.slice(0, 120), status: i.status, reference: i.reference ?? null, payload: (redact(i.payload) ?? undefined) as Prisma.InputJsonValue | undefined, detail: i.detail?.slice(0, 500) ?? null, lastAttemptAt: new Date() },
    });
  } catch (err) {
    logger.error({ err }, 'could not write an integration log entry');
    return null;
  }
}

// ───────────── API clients: keys look like mfy_<8 characters>_<40 characters>; only a hash is stored.
const hash = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

export async function createApiClient(name: string, scopes: string[], createdById: string | null) {
  const prefix = `mfy_${crypto.randomBytes(4).toString('hex')}`;
  const key = `${prefix}_${crypto.randomBytes(20).toString('hex')}`;
  const row = await prisma.apiClient.create({ data: { name, prefix, keyHash: hash(key), scopes, createdById } });
  return { row, key };
}

/** Returns the client for a presented key, or null (wrong, unknown or revoked). Updates "last used". */
export async function verifyApiKey(key: string | undefined | null) {
  if (!key || !/^mfy_[0-9a-f]{8}_[0-9a-f]{40}$/.test(key)) return null;
  const c = await prisma.apiClient.findUnique({ where: { keyHash: hash(key) } });
  if (!c || c.revokedAt) return null;
  await prisma.apiClient.update({ where: { id: c.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  return c;
}
