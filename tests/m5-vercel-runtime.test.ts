import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import { ACCOUNTS, P, PDF, PNG, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';
import { env } from '../src/config/env';
import { storage, S3Storage, normalisePublicUrl, keyFromPublicUrl } from '../src/services/storage';
import { acquireLease, releaseLease, runJobOnce, LEASE_MS } from '../src/modules/internal/cron';
import { JOBS, type JobDef } from '../src/jobs/registry';
import { PgRateLimitStore } from '../src/middleware/rate-limit-store';
import { decryptBuffer } from '../src/lib/crypto';

const CRON = { Authorization: `Bearer ${env.CRON_SECRET}` };

describe('cron endpoints (Vercel Cron)', () => {
  it('refuse a missing or wrong secret, and are switched off without CRON_SECRET', async () => {
    expect((await api().get(`${P}/internal/cron/finance.reconcile`)).status).toBe(401);
    expect((await api().get(`${P}/internal/cron/finance.reconcile`).set({ Authorization: 'Bearer wrong' })).status).toBe(401);
    const saved = env.CRON_SECRET;
    (env as { CRON_SECRET?: string }).CRON_SECRET = undefined;
    try {
      expect((await api().get(`${P}/internal/cron/finance.reconcile`).set(CRON)).status).toBe(404);
    } finally {
      (env as { CRON_SECRET?: string }).CRON_SECRET = saved;
    }
  });

  it('a normal user token is not enough', async () => {
    const tok = await login(ACCOUNTS.super);
    expect((await api().get(`${P}/internal/cron/finance.reconcile`).set(bearer(tok))).status).toBe(401);
  });

  it('runs a job once, records it, and answers 404 for an unknown job', async () => {
    const res = await api().get(`${P}/internal/cron/orders.expire-unpaid`).set(CRON);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ job: 'orders.expire-unpaid', status: 'ok' });
    const row = await prisma.jobLock.findUniqueOrThrow({ where: { name: 'orders.expire-unpaid' } });
    expect(row.lastStatus).toBe('ok');
    expect(row.lockedUntil.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await api().get(`${P}/internal/cron/no.such.job`).set(CRON)).status).toBe(404);
    const list = await api().get(`${P}/internal/cron`).set(CRON);
    expect(list.body.jobs).toHaveLength(JOBS.length);
  });

  it('every registered job can be called by name', async () => {
    for (const j of JOBS.filter((x) => x.name !== 'accounts.delete-unused')) {
      const res = await api().get(`${P}/internal/cron/${j.name}`).set(CRON);
      expect([j.name, res.status]).toEqual([j.name, 200]);
    }
  });

  it('a job already running is skipped, never run twice at the same time', async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow: JobDef = { name: 'test.slow', cron: '* * * * *', vercelCron: '* * * * *', needsPaidVercelPlan: false, what: 'test', run: async () => { runs += 1; await gate; return 'done'; } };
    const first = runJobOnce(slow);
    await new Promise((r) => setTimeout(r, 150));
    const second = await runJobOnce(slow);
    expect(second.status).toBe('skipped');
    release();
    expect((await first).status).toBe('ok');
    expect(runs).toBe(1);
    // After it finished the lease is free again.
    expect((await runJobOnce(slow)).status).toBe('ok');
    expect(runs).toBe(2);
  });

  it('a crashed run frees the job after the lease time, and a failed job is recorded and answers 500', async () => {
    const owner = crypto.randomUUID();
    const t0 = new Date('2026-12-23T10:00:00Z');
    expect(await acquireLease('test.lease', owner, t0)).toBe(true);
    expect(await acquireLease('test.lease', 'other', new Date(t0.getTime() + 60_000))).toBe(false);
    expect(await acquireLease('test.lease', 'other', new Date(t0.getTime() + LEASE_MS + 1))).toBe(true);
    await releaseLease('test.lease', 'other', { ok: true, ms: 1 });
    const failing: JobDef = { name: 'test.fail', cron: '* * * * *', vercelCron: '* * * * *', needsPaidVercelPlan: false, what: 'test', run: async () => { throw new Error('boom'); } };
    const out = await runJobOnce(failing);
    expect(out).toMatchObject({ status: 'failed', error: 'boom' });
    const row = await prisma.jobLock.findUniqueOrThrow({ where: { name: 'test.fail' } });
    expect(row).toMatchObject({ lastStatus: 'failed', lastError: 'boom' });
    expect(await acquireLease('test.fail', 'next')).toBe(true);
  });

  it('vercel.json lists every job at its schedule converted from South African time to UTC', () => {
    const v = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../vercel.json'), 'utf8'));
    expect(v.crons.map((c: { path: string }) => c.path).sort()).toEqual(JOBS.map((j) => `/api/v1/internal/cron/${j.name}`).sort());
    for (const j of JOBS) {
      expect(v.crons.find((c: { path: string }) => c.path.endsWith(`/${j.name}`)).schedule).toBe(j.vercelCron);
      const [min, hour] = j.cron.split(' ');
      const [vmin, vhour] = j.vercelCron.split(' ');
      expect(vmin).toBe(min);
      // Fixed daily times move back two hours (SAST = UTC+2, no daylight saving); "every hour/minute" schedules are unchanged.
      if (/^\d+$/.test(hour)) expect(Number(vhour)).toBe((Number(hour) + 22) % 24);
      else expect(vhour).toBe(hour);
      // Schedules that run more than once a day need a paid Vercel plan.
      expect(j.needsPaidVercelPlan).toBe(!/^\d+$/.test(hour) || !/^\d+$/.test(min));
    }
  });
});

describe('S3-compatible storage driver', () => {
  const objects = new Map<string, { body: Buffer; type?: string }>();
  const fake = {
    async send(cmd: { constructor: { name: string }; input: { Key: string; Body?: Buffer; ContentType?: string } }) {
      const name = cmd.constructor.name;
      const { Key } = cmd.input;
      if (name === 'PutObjectCommand') { objects.set(Key, { body: Buffer.from(cmd.input.Body!), type: cmd.input.ContentType }); return {}; }
      if (name === 'DeleteObjectCommand') { objects.delete(Key); return {}; }
      const o = objects.get(Key);
      if (!o) throw Object.assign(new Error('missing'), { name: name === 'HeadObjectCommand' ? 'NotFound' : 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      if (name === 'HeadObjectCommand') return { ContentLength: o.body.length };
      return { Body: { transformToByteArray: async () => new Uint8Array(o.body) } };
    },
  };
  let s3: S3Storage;
  beforeAll(() => {
    (env as { S3_BUCKET?: string }).S3_BUCKET = 'martify-test-bucket';
    s3 = new S3Storage(fake as unknown as S3Client);
  });

  it('stores public files as they are and returns the public address', async () => {
    const f = await s3.put('public', 'product-images/v1', 'photo.png', PNG, 'image/png');
    expect(f.key).toMatch(/^public\/product-images\/v1\/[0-9a-f-]{36}\.png$/);
    expect(f.url).toBe(`${env.PUBLIC_FILES_URL}/${f.key}`);
    expect(objects.get(f.key)!.body.equals(PNG)).toBe(true);
    expect((await s3.get(f.key)).equals(PNG)).toBe(true);
    expect(await s3.sizeOf(f.key)).toBe(PNG.length);
  });

  it('encrypts private files before they leave the server and decrypts them on the way back', async () => {
    const f = await s3.put('private', 'vendor-documents/v1', 'id.pdf', PDF, 'application/pdf');
    expect(f.url).toBeNull();
    const stored = objects.get(f.key)!;
    expect(stored.body.equals(PDF)).toBe(false);
    expect(stored.body.includes(Buffer.from('%PDF'))).toBe(false);
    expect(decryptBuffer(stored.body).equals(PDF)).toBe(true);
    expect((await s3.get(f.key)).equals(PDF)).toBe(true);
    await s3.delete(f.key);
    expect(await s3.sizeOf(f.key)).toBeNull();
  });

  it('makes a signed upload address that is bound to the key, type and size', async () => {
    const real = new S3Client({ region: 'auto', endpoint: 'https://storage.martify.test', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example-secret-for-tests' } });
    const t = await new S3Storage(real).createUploadTarget('incoming/product-image/v1/abc.png', 'image/png', 1234);
    expect(t.method).toBe('PUT');
    const u = new URL(t.url);
    expect(u.host).toContain('storage.martify.test');
    expect(decodeURIComponent(u.pathname)).toContain('incoming/product-image/v1/abc.png');
    expect(u.searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toMatch(/content-length/);
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toMatch(/content-type/);
    expect(t.headers['Content-Type']).toBe('image/png');
  });
});

describe('public file addresses', () => {
  it('are rebuilt from the configured base address', () => {
    const key = 'public/product-images/0b8f6f08-5f8b-4a77-9d3a-1c2d3e4f5a6b/0b8f6f08-5f8b-4a77-9d3a-1c2d3e4f5a6b.jpg';
    expect(normalisePublicUrl(`http://localhost:4000/files/${key}`)).toBe(`${env.PUBLIC_FILES_URL}/${key}`);
    expect(normalisePublicUrl(`https://old-api.example.test/files/${key}?x=1`)).toBe(`${env.PUBLIC_FILES_URL}/${key}`);
    expect(normalisePublicUrl('/images/hero_marketplace.jpg')).toBe('/images/hero_marketplace.jpg');
    expect(normalisePublicUrl('https://elsewhere.test/a.jpg')).toBe('https://elsewhere.test/a.jpg');
    expect(keyFromPublicUrl(`${env.PUBLIC_FILES_URL}/${key}`)).toBe(key);
    expect(keyFromPublicUrl('https://elsewhere.test/a.jpg')).toBeNull();
    expect(normalisePublicUrl(null)).toBeNull();
  });
});

describe('direct-to-storage uploads', () => {
  const store = storage as unknown as { directUploads: boolean; createUploadTarget: unknown };
  const original = { directUploads: storage.directUploads, createUploadTarget: storage.createUploadTarget };
  const fakeTarget = async (key: string, type: string) => ({ url: `https://upload.test/${key}`, method: 'PUT' as const, headers: { 'Content-Type': type }, expiresInSeconds: 600 });
  const enable = () => { store.directUploads = true; store.createUploadTarget = fakeTarget; };
  afterEach(() => { store.directUploads = original.directUploads; store.createUploadTarget = original.createUploadTarget; });

  it('with the local disk, presign says "not direct" so the old multipart upload is used', async () => {
    const tok = await login(ACCOUNTS.vendor);
    const res = await api().post(`${P}/vendor/uploads/images/presign`).set(bearer(tok)).send({ files: [{ name: 'a.png', type: 'image/png', size: 100 }] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ direct: false, items: [] });
    expect((await api().post(`${P}/vendor-applications/uploads/presign`).send({ files: [{ name: 'a.pdf', type: 'application/pdf', size: 100 }] })).body.direct).toBe(false);
  });

  it('product photos: presign, upload to the bucket, finalize', async () => {
    enable();
    const tok = await login(ACCOUNTS.vendor);
    const pre = await api().post(`${P}/vendor/uploads/images/presign`).set(bearer(tok)).send({ files: [{ name: 'front.png', type: 'image/png', size: PNG.length }] });
    expect(pre.status).toBe(200);
    const item = pre.body.items[0];
    expect(pre.body.direct).toBe(true);
    expect(item.target.url).toContain('https://upload.test/incoming/product-image/');
    expect(item.uploadId).toMatch(/^incoming\/product-image\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/);
    // The browser sends the file straight to the bucket.
    await storage.putRaw(item.uploadId, PNG, 'image/png');
    const done = await api().post(`${P}/vendor/uploads/images/finalize`).set(bearer(tok)).send({ uploads: [{ uploadId: item.uploadId, name: 'front.png' }] });
    expect(done.status).toBe(201);
    expect(done.body.items[0].url).toMatch(new RegExp(`^${env.PUBLIC_FILES_URL}/public/product-images/`));
    expect((await storage.get(done.body.items[0].key)).equals(PNG)).toBe(true);
    // The incoming copy is gone and cannot be finalized again.
    expect(await storage.sizeOf(item.uploadId)).toBeNull();
    expect((await api().post(`${P}/vendor/uploads/images/finalize`).set(bearer(tok)).send({ uploads: [{ uploadId: item.uploadId, name: 'front.png' }] })).status).toBe(422);
  });

  it('refuses wrong types, too-large claims, fake files and another vendor\'s upload', async () => {
    enable();
    const tok = await login(ACCOUNTS.vendor);
    const body = (f: object) => api().post(`${P}/vendor/uploads/images/presign`).set(bearer(tok)).send({ files: [f] });
    expect((await body({ name: 'a.html', type: 'text/html', size: 100 })).status).toBe(422);
    expect((await body({ name: 'a.png', type: 'image/png', size: 6 * 1024 * 1024 })).status).toBe(422);
    expect((await body({ name: 'a.pdf', type: 'application/pdf', size: 100 })).status).toBe(422);
    // A file that is not really a PNG is refused and removed.
    const item = (await body({ name: 'a.png', type: 'image/png', size: 40 })).body.items[0];
    await storage.putRaw(item.uploadId, Buffer.from('<html>not an image at all, just text</html>'), 'image/png');
    const bad = await api().post(`${P}/vendor/uploads/images/finalize`).set(bearer(tok)).send({ uploads: [{ uploadId: item.uploadId, name: 'a.png' }] });
    expect(bad.status).toBe(422);
    expect(await storage.sizeOf(item.uploadId)).toBeNull();
    // An upload that belongs to somebody else (different folder) is refused.
    const foreign = `incoming/product-image/00000000-0000-4000-8000-000000000000/${crypto.randomUUID()}.png`;
    await storage.putRaw(foreign, PNG, 'image/png');
    expect((await api().post(`${P}/vendor/uploads/images/finalize`).set(bearer(tok)).send({ uploads: [{ uploadId: foreign, name: 'x.png' }] })).status).toBe(422);
    // A file that never arrived.
    const missing = `incoming/product-image/${item.uploadId.split('/')[2]}/${crypto.randomUUID()}.png`;
    expect((await api().post(`${P}/vendor/uploads/images/finalize`).set(bearer(tok)).send({ uploads: [{ uploadId: missing, name: 'x.png' }] })).status).toBe(422);
    await storage.delete(foreign);
  });

  it('vendor documents: direct upload ends in an encrypted private file', async () => {
    enable();
    const tok = await login(ACCOUNTS.vendor);
    const pre = await api().post(`${P}/vendor/uploads/documents/presign`).set(bearer(tok)).send({ files: [{ name: 'vat.pdf', type: 'application/pdf', size: PDF.length }] });
    const item = pre.body.items[0];
    await storage.putRaw(item.uploadId, PDF, 'application/pdf');
    const res = await api().post(`${P}/vendor/documents`).set(bearer(tok)).send({ type: 'vat', uploadId: item.uploadId, name: 'vat.pdf' });
    expect(res.status).toBe(201);
    const doc = await prisma.vendorDocument.findFirstOrThrow({ where: { originalName: 'vat.pdf' }, orderBy: { uploadedAt: 'desc' } });
    expect(doc.storageKey).toMatch(/^private\//);
    expect((await storage.getRaw(doc.storageKey)).equals(PDF)).toBe(false);
    expect((await storage.get(doc.storageKey)).equals(PDF)).toBe(true);
    expect(await storage.sizeOf(item.uploadId)).toBeNull();
  });

  it('a vendor application can be sent as JSON with direct uploads', async () => {
    enable();
    const form = {
      entityType: 'sole', legalName: 'Direct Traders', storeName: 'Direct Traders', ownerName: 'Zodwa Owner', contactName: 'Zodwa Owner',
      email: 'direct@traders.test', phone: '082 555 0188', category: 'electronics', addressLine1: '5 Long Street', city: 'Cape Town', province: 'Western Cape',
      postalCode: '8001', bankName: 'FNB', accountHolder: 'Direct Traders', accountType: 'Business cheque', accountNo: '62812345600', branchCode: '250655',
      vatRegistered: false, password: 'Vendor1234', acceptTerms: true,
    };
    const pre = await api().post(`${P}/vendor-applications/uploads/presign`).send({ files: ['id', 'address', 'bank'].map((n) => ({ name: `${n}.pdf`, type: 'application/pdf', size: PDF.length })) });
    expect(pre.body.direct).toBe(true);
    const uploads: Record<string, { uploadId: string; name: string }> = {};
    for (const [i, n] of ['id', 'address', 'bank'].entries()) {
      uploads[n] = { uploadId: pre.body.items[i].uploadId, name: `${n}.pdf` };
      await storage.putRaw(uploads[n].uploadId, PDF, 'application/pdf');
    }
    const res = await api().post(`${P}/vendor-applications`).send({ data: form, uploads });
    expect([res.status, res.body.error?.message]).toEqual([201, undefined]);
    expect(res.body.status).toBe('Pending review');
    const vendor = await prisma.vendor.findFirstOrThrow({ where: { email: 'direct@traders.test' }, include: { documents: true } });
    expect(vendor.documents.map((d) => d.type).sort()).toEqual(['address', 'bank', 'id']);
    for (const u of Object.values(uploads)) expect(await storage.sizeOf(u.uploadId)).toBeNull();
    // A missing document is still refused.
    const none = await api().post(`${P}/vendor-applications`).send({ data: { ...form, email: 'direct2@traders.test' }, uploads: {} });
    expect(none.status).toBe(422);
  });
});

describe('shared rate-limit counters (PostgreSQL)', () => {
  it('count across calls, restart after the window, and can be reset', async () => {
    const store = new PgRateLimitStore('test limiter');
    store.init({ windowMs: 400 } as never);
    expect((await store.increment('ip:1')).totalHits).toBe(1);
    expect((await store.increment('ip:1')).totalHits).toBe(2);
    expect((await store.increment('ip:2')).totalHits).toBe(1);
    await store.decrement('ip:1');
    expect((await store.increment('ip:1')).totalHits).toBe(2);
    await new Promise((r) => setTimeout(r, 450));
    expect((await store.increment('ip:1')).totalHits).toBe(1);
    await store.resetKey('ip:1');
    expect((await store.increment('ip:1')).totalHits).toBe(1);
    // Another limiter has its own counters for the same key.
    const other = new PgRateLimitStore('another limiter');
    other.init({ windowMs: 400 } as never);
    expect((await other.increment('ip:1')).totalHits).toBe(1);
  });
});

describe('health', () => {
  it('has a deep check (database) and a light one', async () => {
    expect((await api().get(`${P}/health`)).body.status).toBe('ok');
    expect((await api().get(`${P}/health/live`)).body.status).toBe('ok');
  });
});

describe('/files with bucket storage', () => {
  it('serves public files through the API, and nothing else', async () => {
    const { default: request } = await import('supertest');
    const { createApp } = await import('../src/app.js');
    const store = storage as unknown as { name: string };
    const before = store.name;
    store.name = 's3'; // makes createApp() register the bucket route instead of the disk folder (reads still use the local test disk)
    try {
      const app = createApp();
      const pub = await storage.put('public', 'product-images/test', 'p.png', PNG, 'image/png');
      const res = await request(app).get(`/files/${pub.key}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('image/png');
      expect(res.headers['cache-control']).toContain('max-age');
      expect(Buffer.from(res.body).equals(PNG)).toBe(true);
      const priv = await storage.put('private', 'vendor-documents/test', 'p.pdf', PDF, 'application/pdf');
      expect((await request(app).get(`/files/${priv.key}`)).status).toBe(404);
      expect((await request(app).get(`/files/public/product-images/test/${crypto.randomUUID()}.png`)).status).toBe(404);
      expect((await request(app).get('/files/public/../private/x.pdf')).status).toBe(404);
    } finally {
      store.name = before;
    }
  });
});

describe('first admin for a hosted site', () => {
  it('is created from SEED_ADMIN_* once, with a forced password change and 2FA, and weak passwords are refused', async () => {
    const { seedFirstAdmin } = await import('../src/seed/admin.js');
    expect(await seedFirstAdmin(prisma, {})).toMatchObject({ created: false });
    await expect(seedFirstAdmin(prisma, { SEED_ADMIN_EMAIL: 'first.admin@martify.test' } as never)).rejects.toThrow(/both/);
    await expect(seedFirstAdmin(prisma, { SEED_ADMIN_EMAIL: 'first.admin@martify.test', SEED_ADMIN_PASSWORD: 'short' } as never)).rejects.toThrow(/12 characters/);
    const env2 = { SEED_ADMIN_EMAIL: 'First.Admin@martify.test', SEED_ADMIN_PASSWORD: crypto.randomBytes(12).toString('hex') } as never;
    expect(await seedFirstAdmin(prisma, env2)).toMatchObject({ created: true, email: 'first.admin@martify.test' });
    const u = await prisma.user.findUniqueOrThrow({ where: { email: 'first.admin@martify.test' }, include: { roles: { include: { role: true } } } });
    expect(u.roles.map((r) => r.role.key)).toEqual(['SUPER_ADMIN']);
    expect(u).toMatchObject({ twoFactorEnabled: true, mustChangePassword: true });
    expect(await seedFirstAdmin(prisma, env2)).toMatchObject({ created: false, reason: 'account already exists' });
  });
});
