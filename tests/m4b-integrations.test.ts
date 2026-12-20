import { prisma } from '../src/lib/prisma';
import { api, P, ACCOUNTS, bearer, login } from './helpers';

/** Module 4B part 4: the API integrations page: status with masked keys, webhook events, logs, retry, API clients. */

const t: Record<string, string> = {};
const get = (token: string, url: string, query: object = {}) => api().get(`${P}${url}`).query(query).set(bearer(token));
const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);
const SECRET = 'test-shipday-webhook-secret';

beforeAll(async () => {
  for (const k of ['super', 'finance', 'marketplace', 'customer', 'vendor'] as const) t[k] = await login(ACCOUNTS[k]);
});
afterAll(async () => { await prisma.integrationLog.deleteMany({ where: { event: { startsWith: 'M4B' } } }); });

describe('integrations status', () => {
  it('is visible to Super, Marketplace and Finance but not to customers or vendors, and never shows a full secret', async () => {
    for (const k of ['super', 'marketplace', 'finance']) expect((await get(t[k], '/admin/integrations/status')).status, k).toBe(200);
    for (const k of ['customer', 'vendor']) expect((await get(t[k], '/admin/integrations/status')).status, k).toBe(403);
    const res = await get(t.super, '/admin/integrations/status');
    const ids = res.body.integrations.map((i: { id: string }) => i.id);
    expect(ids).toEqual(expect.arrayContaining(['payfast', 'shipday', 'email', 'sms', 'storage']));
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/PAYFAST_MERCHANT_KEY|passphrase":"[^"]+"/);
    const sd = res.body.integrations.find((i: { id: string }) => i.id === 'shipday');
    expect(sd.webhook).toMatch(/\/api\/v1\/webhooks\/shipday$/);
    expect(sd.keys.find((k: { label: string }) => k.label === 'Webhook token').value).toBe('Set (hidden)');
  });
});

describe('webhook events and logs', () => {
  it('logs a refused and a not-understood Shipday call and lists them with filters', async () => {
    expect((await api().post(`${P}/webhooks/shipday`).set('token', 'wrong').send({ event: 'ORDER_COMPLETED' })).status).toBe(401);
    expect((await api().post(`${P}/webhooks/shipday`).set('token', SECRET).send({ nothing: true })).status).toBe(422);
    const rejected = await get(t.marketplace, '/admin/integrations/events', { provider: 'SHIPDAY', status: 'REJECTED' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.events.length).toBeGreaterThanOrEqual(2);
    expect(rejected.body.events.every((e: { status: string; provider: string }) => e.status === 'REJECTED' && e.provider === 'SHIPDAY')).toBe(true);
    expect(JSON.stringify(rejected.body)).not.toContain(SECRET);
    expect((await get(t.super, '/admin/integrations/events', { status: 'NOPE' })).status).toBe(422);
    expect((await get(t.super, '/admin/integrations/events', { from: '2999-01-01' })).body.events).toEqual([]);
  });

  it('shows PayFast notifications with their outcome and redacted payload', async () => {
    await prisma.paymentNotification.create({ data: { providerPaymentId: 'PF-M4B-1', paymentStatus: 'COMPLETE', payload: { m_payment_id: 'X', passphrase: 'hunter2', amount_gross: '10.00' }, result: 'rejected', reason: 'Signature does not match' } });
    const res = await get(t.finance, '/admin/integrations/events', { provider: 'PAYFAST', q: 'PF-M4B-1' });
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0]).toMatchObject({ status: 'REJECTED', retryable: false, detail: 'Signature does not match' });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
    await prisma.paymentNotification.deleteMany({ where: { providerPaymentId: 'PF-M4B-1' } });
  });

  it('retries a failed Shipday event once, needs the manage right, and refuses PayFast or non-failed entries', async () => {
    const failed = await prisma.integrationLog.create({ data: { provider: 'SHIPDAY', direction: 'IN', event: 'M4B ORDER_COMPLETED', status: 'FAILED', payload: { event: 'ORDER_COMPLETED', order: { id: 'does-not-exist-m4b' } } } });
    expect((await post(t.marketplace, `/admin/integrations/logs/${failed.id}/retry`)).status).toBe(403);
    const ok = await post(t.super, `/admin/integrations/logs/${failed.id}/retry`);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('IGNORED');
    expect(ok.body.attempts).toBe(2);
    expect((await post(t.super, `/admin/integrations/logs/${failed.id}/retry`)).status).toBe(409);
    expect(await prisma.auditLog.count({ where: { action: 'integration.retry', entityId: failed.id } })).toBe(1);
    const pf = await prisma.integrationLog.create({ data: { provider: 'PAYFAST', direction: 'IN', event: 'M4B ITN', status: 'FAILED', payload: { a: 1 } } });
    const no = await post(t.super, `/admin/integrations/logs/${pf.id}/retry`);
    expect(no.status).toBe(409);
    expect(no.body.error.message).toMatch(/PayFast/);
  });
});

describe('API clients', () => {
  it('creates a key shown once, stores only a hash, accepts it on /integrations/ping and stops after revoke', async () => {
    expect((await post(t.marketplace, '/admin/integrations/clients', { name: 'Warehouse scanner', scopes: ['orders:read'] })).status).toBe(403);
    expect((await post(t.super, '/admin/integrations/clients', { name: 'x', scopes: ['orders:read'] })).status).toBe(422);
    expect((await post(t.super, '/admin/integrations/clients', { name: 'Warehouse scanner', scopes: ['everything'] })).status).toBe(422);
    const made = await post(t.super, '/admin/integrations/clients', { name: 'M4B Warehouse scanner', scopes: ['orders:read', 'reports:read'] });
    expect(made.status).toBe(201);
    const key: string = made.body.key;
    expect(key).toMatch(/^mfy_[0-9a-f]{8}_[0-9a-f]{40}$/);
    const row = await prisma.apiClient.findUniqueOrThrow({ where: { id: made.body.id } });
    expect(JSON.stringify(row)).not.toContain(key);
    const list = await get(t.finance, '/admin/integrations/clients');
    expect(JSON.stringify(list.body)).not.toContain(key);
    expect(list.body.clients.find((c: { id: string }) => c.id === made.body.id).lastUsedAt).toBeNull();
    expect((await api().get(`${P}/integrations/ping`)).status).toBe(401);
    expect((await api().get(`${P}/integrations/ping`).set('x-api-key', key.slice(0, -1) + (key.endsWith('0') ? '1' : '0'))).status).toBe(401);
    const ping = await api().get(`${P}/integrations/ping`).set('x-api-key', key);
    expect(ping.status).toBe(200);
    expect(ping.body.scopes).toEqual(['orders:read', 'reports:read']);
    expect((await get(t.finance, '/admin/integrations/clients')).body.clients.find((c: { id: string }) => c.id === made.body.id).lastUsedAt).not.toBeNull();
    expect((await api().delete(`${P}/admin/integrations/clients/${made.body.id}`).set(bearer(t.super))).status).toBe(200);
    expect((await api().get(`${P}/integrations/ping`).set('x-api-key', key)).status).toBe(401);
    expect((await api().delete(`${P}/admin/integrations/clients/${made.body.id}`).set(bearer(t.super))).status).toBe(409);
    await prisma.apiClient.delete({ where: { id: made.body.id } });
  });
});
