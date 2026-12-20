import { z } from 'zod';
import { perm } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { conflict, notFound } from '../../lib/errors';
import { validate } from '../../middleware/validate';
import { formatSaDateTime } from '../../lib/datetime';
import { audit } from '../../services/audit';
import { handleShipdayEvent, webhookSchema } from '../logistics/provider-events';
import { API_SCOPES, createApiClient, logIntegration, maskKey, redact } from '../integrations/service';
import { adminRouter as r } from './router';

/** API integrations page: connections, webhook events, logs, retry of failed handling, and API clients (keys shown once, stored hashed). */

const when = (d: Date | null) => (d ? formatSaDateTime(d) : null);
const idParam = z.object({ id: z.string().uuid() });
const day = (s?: string, end = false) => (s ? new Date(`${s}T${end ? '23:59:59.999' : '00:00:00.000'}+02:00`) : undefined);

r.get('/integrations/status', perm('integrations.read'), asyncHandler(async (_req, res) => {
  const [lastPf, lastSd, failedPf, failedSd, failedLogs] = await Promise.all([
    prisma.paymentNotification.findFirst({ orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    prisma.shipmentWebhookEvent.findFirst({ orderBy: { receivedAt: 'desc' }, select: { receivedAt: true } }),
    prisma.paymentNotification.count({ where: { result: 'rejected', createdAt: { gte: new Date(Date.now() - 7 * 86400000) } } }),
    prisma.shipmentWebhookEvent.count({ where: { outcome: 'unknown_order', receivedAt: { gte: new Date(Date.now() - 7 * 86400000) } } }),
    prisma.integrationLog.groupBy({ by: ['provider'], where: { status: { in: ['FAILED', 'REJECTED'] }, createdAt: { gte: new Date(Date.now() - 7 * 86400000) } }, _count: true }),
  ]);
  const logFails = (p: string) => failedLogs.find((x) => x.provider === p)?._count ?? 0;
  const live = (mode: string) => (mode === 'mock' ? 'Test mode' : mode === 'sandbox' ? 'Sandbox' : 'Live');
  const payfastReady = env.PAYFAST_MODE === 'mock' || Boolean(env.PAYFAST_MERCHANT_ID && env.PAYFAST_MERCHANT_KEY);
  const shipdayReady = env.SHIPDAY_MODE === 'mock' || Boolean(env.SHIPDAY_API_KEY && env.SHIPDAY_WEBHOOK_SECRET);
  res.json({
    integrations: [
      {
        id: 'payfast', name: 'PayFast', purpose: 'Card and instant EFT payments', environment: live(env.PAYFAST_MODE), configured: payfastReady,
        status: !payfastReady ? 'Needs set-up' : 'Connected', lastEvent: when(lastPf?.createdAt ?? null), problems7d: failedPf + logFails('PAYFAST'),
        webhook: `${env.API_PUBLIC_URL}/api/v1/payments/payfast/itn`,
        keys: [{ label: 'Merchant ID', value: maskKey(env.PAYFAST_MERCHANT_ID) }, { label: 'Merchant key', value: env.PAYFAST_MERCHANT_KEY ? 'Set (hidden)' : null }, { label: 'Passphrase', value: env.PAYFAST_PASSPHRASE ? 'Set (hidden)' : null }],
      },
      {
        id: 'shipday', name: 'Shipday', purpose: 'Courier dispatch and delivery updates', environment: live(env.SHIPDAY_MODE), configured: shipdayReady,
        status: !shipdayReady ? 'Needs set-up' : 'Connected', lastEvent: when(lastSd?.receivedAt ?? null), problems7d: failedSd + logFails('SHIPDAY'),
        webhook: `${env.API_PUBLIC_URL}/api/v1/webhooks/shipday`,
        keys: [{ label: 'API key', value: maskKey(env.SHIPDAY_API_KEY) }, { label: 'Webhook token', value: env.SHIPDAY_WEBHOOK_SECRET ? 'Set (hidden)' : null }],
      },
      { id: 'email', name: 'Email', purpose: 'Order, security and account emails', environment: env.SMTP_HOST ? 'Live' : 'Test mode', configured: Boolean(env.SMTP_HOST), status: env.SMTP_HOST ? 'Connected' : 'Test mode', lastEvent: null, problems7d: 0, webhook: null, keys: [{ label: 'SMTP host', value: env.SMTP_HOST ?? null }, { label: 'SMTP password', value: env.SMTP_PASSWORD ? 'Set (hidden)' : null }] },
      { id: 'sms', name: 'SMS', purpose: 'One-time codes and delivery text messages', environment: 'Test mode', configured: false, status: 'Test mode', lastEvent: null, problems7d: 0, webhook: null, keys: [] },
      { id: 'storage', name: 'File storage', purpose: 'Product pictures and private documents', environment: env.STORAGE_DRIVER === 's3' ? 'Cloud storage' : 'This server', configured: true, status: 'Connected', lastEvent: null, problems7d: 0, webhook: null, keys: [] },
    ],
  });
}));

type Row = { source: 'payment_notifications' | 'shipment_webhook_events' | 'integration_logs'; id: string; provider: string; event: string; status: string; reference: string | null; detail: string | null; at: Date; payload: unknown; retryable: boolean; attempts: number };
const PF_STATUS: Record<string, string> = { processed: 'PROCESSED', duplicate: 'IGNORED', rejected: 'REJECTED' };
const SD_STATUS: Record<string, string> = { applied: 'PROCESSED', ignored: 'IGNORED', unknown_order: 'IGNORED', received: 'RECEIVED' };

const filters = z.object({
  provider: z.enum(['PAYFAST', 'SHIPDAY']).optional(),
  status: z.enum(['RECEIVED', 'PROCESSED', 'IGNORED', 'REJECTED', 'FAILED']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  q: z.string().trim().max(80).optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Webhook events from every source in one list: PayFast notifications, Shipday events, and rejected/failed ones we logged. */
async function collect(f: z.infer<typeof filters>): Promise<Row[]> {
  const gte = day(f.from); const lte = day(f.to, true);
  const range = (k: string) => (gte || lte ? { [k]: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } } : {});
  const rows: Row[] = [];
  if (!f.provider || f.provider === 'PAYFAST') {
    const pf = await prisma.paymentNotification.findMany({ where: { ...range('createdAt'), ...(f.q ? { OR: [{ providerPaymentId: { contains: f.q } }, { reason: { contains: f.q, mode: 'insensitive' } }] } : {}) }, orderBy: { createdAt: 'desc' }, take: f.limit });
    for (const x of pf) rows.push({ source: 'payment_notifications', id: x.id, provider: 'PAYFAST', event: `Payment ${x.paymentStatus ?? 'notification'}${x.simulated ? ' (test)' : ''}`, status: PF_STATUS[x.result] ?? 'IGNORED', reference: x.providerPaymentId, detail: x.reason, at: x.createdAt, payload: redact(x.payload), retryable: false, attempts: 1 });
  }
  if (!f.provider || f.provider === 'SHIPDAY') {
    const sd = await prisma.shipmentWebhookEvent.findMany({ where: { ...range('receivedAt'), ...(f.q ? { OR: [{ providerOrderId: { contains: f.q } }, { event: { contains: f.q, mode: 'insensitive' } }] } : {}) }, orderBy: { receivedAt: 'desc' }, take: f.limit });
    for (const x of sd) rows.push({ source: 'shipment_webhook_events', id: x.id, provider: 'SHIPDAY', event: x.event, status: SD_STATUS[x.outcome] ?? 'IGNORED', reference: x.providerOrderId, detail: x.detail, at: x.receivedAt, payload: redact(x.payload), retryable: false, attempts: 1 });
  }
  const logs = await prisma.integrationLog.findMany({ where: { ...(f.provider ? { provider: f.provider } : {}), ...range('createdAt'), ...(f.q ? { OR: [{ reference: { contains: f.q } }, { event: { contains: f.q, mode: 'insensitive' } }, { detail: { contains: f.q, mode: 'insensitive' } }] } : {}) }, orderBy: { createdAt: 'desc' }, take: f.limit });
  for (const x of logs) rows.push({ source: 'integration_logs', id: x.id, provider: x.provider, event: x.event, status: x.status, reference: x.reference, detail: x.detail, at: x.createdAt, payload: x.payload, retryable: x.provider === 'SHIPDAY' && x.status === 'FAILED' && x.payload != null, attempts: x.attempts });
  return rows.filter((x) => !f.status || x.status === f.status).sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, f.limit);
}

r.get('/integrations/events', perm('integrations.read'), validate(filters, 'query'), asyncHandler(async (req, res) => {
  const rows = await collect(req.query as unknown as z.infer<typeof filters>);
  res.json({ events: rows.map((x) => ({ key: `${x.source}:${x.id}`, id: x.id, provider: x.provider, event: x.event, status: x.status, reference: x.reference, detail: x.detail, at: formatSaDateTime(x.at), payload: x.payload, retryable: x.retryable, attempts: x.attempts })) });
}));

/**
 * Retry for a failed Shipday event: the stored (secret-free) body is handled again. This is safe because the status engine ignores a move
 * that no longer fits and duplicate events are recognised. PayFast notifications are never replayed by us: money moves only from
 * a notification PayFast itself signs and Martify verifies, and PayFast resends failed ones on its own.
 */
r.post('/integrations/logs/:id/retry', perm('integrations.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const log = await prisma.integrationLog.findUnique({ where: { id: String(req.params.id) } });
  if (!log) throw notFound('Log entry');
  if (log.provider !== 'SHIPDAY') throw conflict('PayFast notifications cannot be replayed from here. PayFast sends them again by itself, and money only moves from a notification PayFast has signed.');
  if (log.status !== 'FAILED' || !log.payload) throw conflict('Only failed Shipday events with a saved message can be tried again.');
  const parsed = webhookSchema.safeParse(log.payload);
  if (!parsed.success) throw conflict('The saved message can no longer be read, so it cannot be tried again.');
  let status: string; let detail: string;
  try {
    const out = await handleShipdayEvent(parsed.data, 'SHIPDAY');
    status = out.status === 'applied' ? 'PROCESSED' : 'IGNORED';
    detail = `Tried again: ${out.status}${'detail' in out && out.detail ? ` – ${out.detail}` : ''}`;
  } catch {
    status = 'FAILED'; detail = 'Tried again and it failed again. The problem is written in the server log.';
  }
  const row = await prisma.integrationLog.update({ where: { id: log.id }, data: { status, detail, attempts: { increment: 1 }, lastAttemptAt: new Date(), retriedById: req.user!.id } });
  await audit(req, 'integration.retry', 'integration_log', log.id, { status: log.status }, { status });
  res.json({ status: row.status, detail: row.detail, attempts: row.attempts });
}));

// ───────────── API clients
r.get('/integrations/clients', perm('integrations.read'), asyncHandler(async (_req, res) => {
  const rows = await prisma.apiClient.findMany({ orderBy: { createdAt: 'desc' } });
  res.json({
    scopes: API_SCOPES,
    clients: rows.map((c) => ({ id: c.id, name: c.name, prefix: c.prefix, scopes: c.scopes, status: c.revokedAt ? 'Revoked' : 'Active', createdAt: formatSaDateTime(c.createdAt), lastUsedAt: when(c.lastUsedAt), revokedAt: when(c.revokedAt) })),
  });
}));

const clientBody = z.object({ name: z.string().trim().min(3, 'Say what will use this key (at least 3 letters).').max(80), scopes: z.array(z.enum(API_SCOPES)).min(1, 'Choose at least one permission.') });
r.post('/integrations/clients', perm('integrations.manage'), validate(clientBody), asyncHandler(async (req, res) => {
  const { row, key } = await createApiClient(req.body.name, req.body.scopes, req.user!.id);
  await audit(req, 'integration.client_create', 'api_client', row.id, undefined, { name: row.name, prefix: row.prefix, scopes: row.scopes });
  // The full key is in this answer only. It cannot be shown again.
  res.status(201).json({ id: row.id, name: row.name, prefix: row.prefix, scopes: row.scopes, key });
}));

r.delete('/integrations/clients/:id', perm('integrations.manage'), validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const c = await prisma.apiClient.findUnique({ where: { id: String(req.params.id) } });
  if (!c) throw notFound('API client');
  if (c.revokedAt) throw conflict('This key is already revoked.');
  await prisma.apiClient.update({ where: { id: c.id }, data: { revokedAt: new Date() } });
  await audit(req, 'integration.client_revoke', 'api_client', c.id, { prefix: c.prefix }, { revoked: true });
  res.json({ revoked: true });
}));

export { logIntegration };
