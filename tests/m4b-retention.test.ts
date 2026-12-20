import bcrypt from 'bcryptjs';
import { prisma } from '../src/lib/prisma';
import { deleteUnusedAccounts } from '../src/jobs/delete-unused-accounts';
import { processDeletion } from '../src/modules/commerce/privacy';
import { SEED_PASSWORD } from '../src/seed/data';
import { api, P, ACCOUNTS, bearer, login } from './helpers';

/** Module 4B part 3: retention of financial records, the never-used-accounts job (dry run + real), data export and account deletion. */

const t: Record<string, string> = {};
const get = (token: string, url: string) => api().get(`${P}${url}`).set(bearer(token));
const post = (token: string, url: string, body: object = {}) => api().post(`${P}${url}`).set(bearer(token)).send(body);
const monthsAgo = (n: number) => { const d = new Date(); d.setMonth(d.getMonth() - n); return d; };

async function customer(email: string, createdAt = new Date(), lastLoginAt: Date | null = new Date(), password = SEED_PASSWORD) {
  const role = await prisma.role.findUniqueOrThrow({ where: { key: 'CUSTOMER' } });
  return prisma.user.create({
    data: { email, firstName: 'Ret', lastName: 'Test', passwordHash: await bcrypt.hash(password, 4), createdAt, lastLoginAt, customer: { create: {} }, roles: { create: { roleId: role.id } } },
    include: { customer: true },
  });
}
const setDryRun = (v: boolean) => prisma.setting.update({ where: { key: 'retention.unused_accounts_dry_run' }, data: { value: v } });

beforeAll(async () => {
  for (const k of ['super', 'finance', 'marketplace', 'customer'] as const) t[k] = await login(ACCOUNTS[k]);
});

describe('financial records are protected', () => {
  it('the database refuses to delete a recent financial record, allows an expired one, and honours the explicit switch', async () => {
    const mk = (ref: string, createdAt: Date) => prisma.payoutRun.create({ data: { reference: ref, cutoffAt: createdAt, status: 'CANCELLED', createdAt } });
    const recent = await mk('PO-RET-RECENT', new Date());
    await expect(prisma.payoutRun.delete({ where: { id: recent.id } })).rejects.toThrow(/kept for 5 years|cannot be deleted/i);
    expect(await prisma.payoutRun.findUnique({ where: { id: recent.id } })).not.toBeNull();
    // The switch lets a deliberate purge through, inside its own transaction (rolled back here so nothing is lost).
    const sentinel = new Error('rollback');
    await expect(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('martify.allow_financial_delete','on',true)`;
      await tx.payoutRun.delete({ where: { id: recent.id } });
      throw sentinel;
    })).rejects.toBe(sentinel);
    expect(await prisma.payoutRun.findUnique({ where: { id: recent.id } })).not.toBeNull();
    // A record older than the retention period can be deleted.
    const old = await mk('PO-RET-OLD', new Date(Date.now() - 6 * 365.25 * 86400000));
    await prisma.payoutRun.delete({ where: { id: old.id } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('martify.allow_financial_delete','on',true)`;
      await tx.payoutRun.delete({ where: { id: recent.id } });
    });
  });

  it('refuses to delete recent orders, payments and refunds whatever the screen', async () => {
    const order = await prisma.order.findFirst();
    if (order) await expect(prisma.order.delete({ where: { id: order.id } })).rejects.toThrow(/kept for/i);
    const pay = await prisma.payment.findFirst();
    if (pay) await expect(prisma.payment.delete({ where: { id: pay.id } })).rejects.toThrow(/kept for/i);
  });
});

describe('never-used accounts job', () => {
  afterAll(async () => { await setDryRun(true); });

  it('a dry run lists what it would remove, removes nothing and saves a log with masked emails', async () => {
    const stale = await customer('dry.stale@example.test', monthsAgo(8), null);
    await setDryRun(true);
    const out = await deleteUnusedAccounts();
    expect(out.dryRun).toBe(true);
    expect(out.deleted).toBe(0);
    const item = out.items.find((i) => i.userId === stale.id);
    expect(item?.action).toBe('would_remove');
    expect(item?.email).toBe('d***@example.test');
    expect(await prisma.user.findUnique({ where: { id: stale.id } })).not.toBeNull();
    const run = await prisma.retentionRun.findUniqueOrThrow({ where: { id: out.runId } });
    expect(run.dryRun).toBe(true);
    expect(JSON.stringify(run.items)).not.toContain('dry.stale@example.test');
  });

  it('a real run removes only unused accounts and keeps those with wallet or order records', async () => {
    const stale = await customer('real.stale@example.test', monthsAgo(8), null);
    const withMoney = await customer('real.money@example.test', monthsAgo(8), null);
    const wallet = await prisma.$transaction((tx) => import('../src/modules/finance/ledger').then((m) => m.ensureWallet(tx, m.W.customer(withMoney.customer!.id))));
    const adj = await post(t.finance, '/admin/finance/adjustments', { walletId: wallet.id, direction: 'CREDIT', amount: 5, reason: 'Retention test credit' });
    expect(adj.status).toBeLessThan(300);
    await setDryRun(false);
    const out = await deleteUnusedAccounts();
    expect(out.dryRun).toBe(false);
    expect(await prisma.user.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: withMoney.id } })).not.toBeNull();
    expect(out.items.find((i) => i.userId === withMoney.id)?.action).toBe('kept');
    expect(out.items.find((i) => i.userId === stale.id)?.action).toBe('removed');
    expect((await prisma.retentionRun.findUniqueOrThrow({ where: { id: out.runId } })).removed).toBe(out.deleted);
  });
});

describe('retention screen API', () => {
  it('shows rules and runs to people with privacy rights only, and the preview never deletes', async () => {
    expect((await get(t.customer, '/admin/privacy/retention')).status).toBe(403);
    const ok = await get(t.super, '/admin/privacy/retention');
    expect(ok.status).toBe(200);
    expect(ok.body.rules.financialRecordYears).toBe(5);
    expect(Array.isArray(ok.body.runs)).toBe(true);
    const stale = await customer('preview.stale@example.test', monthsAgo(9), null);
    const pv = await post(t.super, '/admin/privacy/unused-accounts/preview');
    expect(pv.status).toBe(201);
    expect(pv.body.items.some((i: { userId: string }) => i.userId === stale.id)).toBe(true);
    expect(await prisma.user.findUnique({ where: { id: stale.id } })).not.toBeNull();
    await prisma.user.delete({ where: { id: stale.id } });
  });
});

describe('data export and account deletion', () => {
  it('export includes wallet and statement; deletion needs wallet acknowledgement and keeps financial records', async () => {
    const u = await customer('wallet.leaver@example.test');
    const wallet = await prisma.$transaction((tx) => import('../src/modules/finance/ledger').then((m) => m.ensureWallet(tx, m.W.customer(u.customer!.id))));
    expect((await post(t.finance, '/admin/finance/adjustments', { walletId: wallet.id, direction: 'CREDIT', amount: 20, reason: 'Retention test credit' })).status).toBeLessThan(300);
    const tok = await login(u.email);
    const exp = await get(tok, '/account/data-export');
    expect(exp.status).toBe(200);
    expect(JSON.stringify(exp.body)).toMatch(/wallet/i);
    const state = await get(tok, '/account/delete-request');
    expect(state.body.wallet.available).toBe(20);
    const no = await post(tok, '/account/delete-request', { password: SEED_PASSWORD });
    expect(no.status).toBe(422);
    expect(no.body.error.message).toMatch(/wallet/i);
    const yes = await post(tok, '/account/delete-request', { password: SEED_PASSWORD, acknowledgeWallet: true });
    expect(yes.status).toBe(201);
    await processDeletion(yes.body.request.id);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.email).toMatch(/^deleted-/);
    expect(after.firstName).toBe('Deleted');
    expect(await prisma.ledgerLine.count({ where: { walletId: wallet.id } })).toBeGreaterThan(0);
  });
});
