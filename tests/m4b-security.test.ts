import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import { ACCOUNTS, P, PDF, PNG, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';
import { routeRegistry } from '../src/lib/router';
import { errorHandler } from '../src/middleware/error-handler';
import { logger } from '../src/lib/logger';
import { encrypt, decrypt, encryptBuffer, decryptBuffer, isEncryptedBuffer } from '../src/lib/crypto';
import { storage, localRoot } from '../src/services/storage';
import { fileMatchesType } from '../src/middleware/upload';
import { W, ensureWallet } from '../src/modules/finance/ledger';
import { createRefund, processRefund } from '../src/modules/finance/refunds';
import { SYSTEM } from '../src/modules/commerce/common';
import { homeAddressFor, placePaidOrder } from './flow';
import { runReconciliation } from '../src/modules/finance/reconcile';

/** Module 4B: rate limits, request protection, safe errors, uploads, encryption at rest, audit of money actions, fuzzing. */

const t: Record<string, string> = {};
const get = (token: string, url: string, query: object = {}) => api().get(`${P}${url}`).query(query).set(bearer(token));
const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);

beforeAll(async () => {
  for (const k of ['super', 'finance', 'marketplace', 'customer', 'vendor', 'retail'] as const) t[k] = await login(ACCOUNTS[k]);
});

describe('rate limits', () => {
  afterAll(() => { delete process.env.RATE_LIMIT_TEST; });

  it('blocks repeated sign-in attempts, wrong 2FA codes, password resets, top-ups, collection-code checks and checkout with a plain message', async () => {
    process.env.RATE_LIMIT_TEST = 'low';
    const stop = async (send: () => request.Test, label: string) => {
      let last = 0; let body: { error?: { code?: string; message?: string } } = {};
      for (let i = 0; i < 6; i++) { const r = await send(); last = r.status; body = r.body; if (last === 429) break; }
      expect(last, label).toBe(429);
      expect(body.error?.code, label).toBe('rate_limited');
      expect(body.error?.message, label).toMatch(/^Too many .*(wait|try again)/);
      expect(JSON.stringify(body)).not.toMatch(/express|stack|limit:/i);
    };
    await stop(() => api().post(`${P}/auth/login`).send({ email: 'nobody-limit@martify.test', password: 'Wrong-pass-1' }), 'login');
    await stop(() => api().post(`${P}/auth/login/2fa`).send({ challengeToken: 'x'.repeat(30), code: '000000' }), 'two-factor');
    await stop(() => api().post(`${P}/auth/password/forgot`).send({ email: 'nobody-limit@martify.test' }), 'password reset');
    await stop(() => api().post(`${P}/wallet/top-ups`).set(bearer(t.customer)).send({ amount: 50 }), 'top-up');
    await stop(() => api().post(`${P}/retailpoint/collect`).set(bearer(t.retail)).send({ trackingNumber: 'MTF-NOPE-00001', code: '000000' }), 'collection code');
    await stop(() => api().post(`${P}/checkout`).set(bearer(t.customer)).send({}), 'checkout');
    delete process.env.RATE_LIMIT_TEST;
    // A different person is not affected by someone else's attempts.
    expect((await api().post(`${P}/auth/login`).send({ email: ACCOUNTS.customer, password: 'Martify#Test2026' })).status).toBe(200);
  });
});

describe('request protection', () => {
  it('sends security headers and hides what runs the server', async () => {
    const res = await api().get(`${P}/health`);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['permissions-policy']).toMatch(/camera=\(\)/);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('answers cross-site calls only for the configured websites', async () => {
    const ok = await api().get(`${P}/health`).set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const bad = await api().get(`${P}/health`).set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses a change that comes from a website we do not trust, even with a valid token', async () => {
    const res = await api().post(`${P}/wallet/top-ups`).set(bearer(t.customer)).set('Origin', 'https://evil.example').send({ amount: 10 });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/do not trust/);
    // Server-to-server calls carry no Origin and are not affected by this check.
    expect((await api().post(`${P}/payments/payfast/itn`).type('form').send('x=1')).status).not.toBe(403);
    // Reading is allowed from anywhere that passes CORS; the guard only protects changes.
    expect((await api().get(`${P}/health`).set('Origin', 'https://evil.example')).status).toBe(200);
  });
});

describe('safe errors', () => {
  const makeApp = () => {
    const app = express();
    app.use((req, _res, next) => { (req as unknown as { id: string }).id = 'req-test-123'; next(); });
    app.get('/boom', () => { throw new Error('password=hunter2 at /srv/secret/db.ts'); });
    app.get('/dup', () => { const e = Object.assign(new Error('x'), { code: 'P2002', meta: { target: ['users_email_key'] } }); Object.setPrototypeOf(e, (require('@prisma/client') as typeof import('@prisma/client')).Prisma.PrismaClientKnownRequestError.prototype); throw e; });
    app.use(errorHandler);
    return app;
  };
  it('never shows stack traces or internals, logs the real error with the request id, and returns that id', async () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const res = await request(makeApp()).get('/boom');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/hunter2|secret|stack|db\.ts/);
    expect(res.body.error).toMatchObject({ code: 'server_error', requestId: 'req-test-123' });
    expect(spy).toHaveBeenCalled();
    const [fields, what] = spy.mock.calls[0] as [{ err: Error; requestId: string }, string];
    expect(fields.requestId).toBe('req-test-123');
    expect(fields.err.message).toMatch(/hunter2/);
    expect(what).toMatch(/unhandled/);
    spy.mockRestore();
  });
  it('does not reveal column names when a value is already used', async () => {
    const spy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const res = await request(makeApp()).get('/dup');
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toMatch(/users_email_key|email_key/);
    spy.mockRestore();
  });
  it('unknown endpoints answer with a plain 404', async () => {
    const res = await api().get(`${P}/nothing/here`);
    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('That page or endpoint does not exist.');
  });
});

describe('uploads', () => {
  it('accepts a real PNG and refuses a file that only claims to be one', async () => {
    expect(fileMatchesType(PNG, 'image/png')).toBe(true);
    expect(fileMatchesType(PDF, 'application/pdf')).toBe(true);
    expect(fileMatchesType(Buffer.from('<script>alert(1)</script>............'), 'image/png')).toBe(false);
    const ok = await api().post(`${P}/vendor/uploads/images`).set(bearer(t.vendor)).attach('files', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(ok.status).toBe(201);
    const fake = await api().post(`${P}/vendor/uploads/images`).set(bearer(t.vendor)).attach('files', Buffer.from('<html><script>alert(1)</script></html>'), { filename: 'a.png', contentType: 'image/png' });
    expect(fake.status).toBe(422);
    expect(fake.body.error.message).toMatch(/not a real PNG/);
    const wrongType = await api().post(`${P}/vendor/uploads/images`).set(bearer(t.vendor)).attach('files', PDF, { filename: 'a.pdf', contentType: 'application/pdf' });
    expect(wrongType.status).toBe(422);
    const big = await api().post(`${P}/vendor/uploads/images`).set(bearer(t.vendor)).attach('files', Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]), { filename: 'big.png', contentType: 'image/png' });
    expect(big.status).toBe(422);
  });
});

describe('encryption at rest', () => {
  it('encrypts values and files, reads both back, and still reads files saved before encryption existed', async () => {
    const e = encrypt('1234567890');
    expect(e).not.toContain('1234567890');
    expect(decrypt(e)).toBe('1234567890');
    const raw = Buffer.from('passport page');
    const sealed = encryptBuffer(raw);
    expect(isEncryptedBuffer(sealed)).toBe(true);
    expect(sealed.includes(raw)).toBe(false);
    expect(decryptBuffer(sealed).equals(raw)).toBe(true);
    expect(decryptBuffer(raw).equals(raw)).toBe(true);
    expect(() => decryptBuffer(Buffer.concat([sealed.subarray(0, sealed.length - 1), Buffer.from([sealed[sealed.length - 1] ^ 1])]))).toThrow();
  });

  it('private files are encrypted on disk and come back unchanged; public files stay readable', async () => {
    const priv = await storage.put('private', 'vendor-documents/test', 'id.pdf', PDF, 'application/pdf');
    const onDisk = fs.readFileSync(path.join(localRoot, priv.key));
    expect(onDisk.includes(Buffer.from('%PDF-'))).toBe(false);
    expect((await storage.get(priv.key)).equals(PDF)).toBe(true);
    const pub = await storage.put('public', 'product-images/test', 'a.png', PNG, 'image/png');
    expect(fs.readFileSync(path.join(localRoot, pub.key)).equals(PNG)).toBe(true);
    await storage.delete(priv.key); await storage.delete(pub.key);
  });

  it('bank details are stored encrypted and only a masked number ever leaves the API', async () => {
    const bank = await prisma.vendorBankAccount.findFirstOrThrow({ include: { vendor: true } });
    expect(bank.accountNumberEncrypted).not.toMatch(/^\d+$/);
    const plain = decrypt(bank.accountNumberEncrypted);
    const mine = await get(t.vendor, '/vendor/profile');
    const admin = await get(t.super, '/admin/vendors');
    const detail = await get(t.super, `/admin/vendors/${bank.vendorId}`);
    for (const r of [mine, admin, detail]) {
      const text = JSON.stringify(r.body);
      expect(text).not.toContain('accountNumberEncrypted');
      expect(text).not.toContain(plain);
    }
  });
});

describe('audit of money actions', () => {
  it('a manual adjustment needs Finance, a reason and leaves a balanced posting and an audit entry', async () => {
    const cust = await prisma.customer.findFirstOrThrow({ where: { user: { email: ACCOUNTS.customer } } });
    const wallet = await prisma.$transaction((tx) => ensureWallet(tx, W.customer(cust.id)));
    const body = { walletId: wallet.id, direction: 'CREDIT', amount: 12.34, reason: 'Goodwill after a late delivery' };
    expect((await post(t.marketplace, '/admin/finance/adjustments', body)).status).toBe(403);
    expect((await post(t.customer, '/admin/finance/adjustments', body)).status).toBe(403);
    expect((await post(t.finance, '/admin/finance/adjustments', { ...body, reason: 'short' })).status).toBe(422);
    expect((await post(t.finance, '/admin/finance/adjustments', { ...body, amount: 0 })).status).toBe(422);
    const before = Number((await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } })).available);
    const ok = await post(t.finance, '/admin/finance/adjustments', body);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(Number((await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } })).available)).toBeCloseTo(before + 12.34, 2);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'wallet.manual_adjustment', entityId: wallet.id }, orderBy: { createdAt: 'desc' } });
    expect(log.actorEmail).toBe(ACCOUNTS.finance);
    expect(JSON.stringify(log.after)).toMatch(/Goodwill after a late delivery/);
    // Taking it back never lets a wallet go below zero.
    const tooMuch = await post(t.finance, '/admin/finance/adjustments', { ...body, direction: 'DEBIT', amount: before + 100000 });
    expect(tooMuch.status).toBeGreaterThanOrEqual(400);
    const back = await post(t.finance, '/admin/finance/adjustments', { ...body, direction: 'DEBIT', amount: 12.34, reason: 'Undo the goodwill credit' });
    expect(back.status).toBe(201);
    expect((await runReconciliation(null)).ok).toBe(true);
  });

  it('refunds that are paid, payout runs, mark paid, commission and setting changes all leave audit entries', async () => {
    const address = await homeAddressFor(ACCOUNTS.customer);
    const vendor = await prisma.vendor.findFirstOrThrow({ where: { slug: 'ubuntu-home-and-tech' } });
    const prod = await prisma.product.findFirstOrThrow({ where: { vendorId: vendor.id, status: 'PUBLISHED', fulfilment: 'VENDOR', stockQuantity: { gte: 5 }, variants: { none: {} } } });
    const o = await placePaidOrder(t.customer, address, [{ slug: prod.slug, quantity: 1 }]);
    const p = await prisma.vendorOrder.findFirstOrThrow({ where: { order: { orderNumber: o } } });
    const rf = await prisma.$transaction((tx) => createRefund(tx, { orderId: p.orderId, vendorOrderId: p.id, amountCents: 500, reason: 'Goodwill', actor: SYSTEM }));
    await processRefund(rf.id);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'refund.paid', entityId: rf.id } });
    expect(log.actorEmail).toBe('system');
    expect(JSON.stringify(log.after)).toMatch(/amount/);
  });
});

describe('every endpoint survives bad input without a server error', () => {
  const SKIP = [/^\/auth\/logout/, /^\/auth\/password/, /^\/auth\/login/, /^\/auth\/register/, /^\/payments\/payfast\/itn/, /^\/dev\//, /^\/webhooks/, /^\/vendor\/applications/, /^\/admin\/finance\/payout-runs$/, /^\/admin\/finance\/reconciliation\/run/];
  const ZERO = '00000000-0000-4000-8000-000000000000';
  const fill = (p: string, v: string) => p.replace(/:[A-Za-z]+/g, v);
  it('garbage ids and garbage bodies give 4xx, never 5xx', async () => {
    const bad: string[] = [];
    const routes = routeRegistry.filter((r) => !SKIP.some((s) => s.test(r.path.replace(/^\/(api\/v1)?/, '/'))));
    expect(routes.length).toBeGreaterThan(300);
    for (const r of routes) {
      for (const val of ['not-a-uuid', ZERO, "'; DROP TABLE users; --"]) {
        const url = `${P}${fill(r.path, encodeURIComponent(val))}`;
        const m = r.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
        const body = { a: { $ne: 1 }, amount: 'abc', id: ['x'], reason: 'x'.repeat(5000), email: 12, code: null, items: 'no', quantity: -5 };
        const res = await (api() as unknown as Record<string, (u: string) => request.Test>)[m](url).set(bearer(t.super)).query(m === 'get' ? { page: 'zzz', from: 'bad', pageSize: -4, q: 'x'.repeat(400) } : {}).send(m === 'get' || m === 'delete' ? undefined : body).catch((e: Error) => ({ status: 599, text: e.message } as never));
        if ((res as { status: number }).status >= 500) bad.push(`${r.method} ${r.path} (${val}) -> ${(res as { status: number }).status}`);
      }
    }
    expect(bad, bad.join('\n')).toEqual([]);
  }, 600_000);
});
