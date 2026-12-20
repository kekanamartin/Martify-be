import { prisma } from '../src/lib/prisma';
import { deleteUnusedAccounts } from '../src/jobs/delete-unused-accounts';
import { InlineQueue } from '../src/services/queue';
import { LocalDiskStorage } from '../src/services/storage';
import { decrypt, encrypt } from '../src/lib/crypto';
import { ACCOUNTS } from './helpers';

const monthsAgo = (n: number) => {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d;
};

async function customer(email: string, createdAt: Date, lastLoginAt: Date | null) {
  const role = await prisma.role.findUniqueOrThrow({ where: { key: 'CUSTOMER' } });
  return prisma.user.create({
    data: { email, firstName: 'Job', lastName: 'Test', passwordHash: 'x', createdAt, lastLoginAt, customer: { create: {} }, roles: { create: { roleId: role.id } } },
  });
}

describe('background jobs and foundation services', () => {
  it('deletes accounts opened but never used after six months, and keeps the rest', async () => {
    const stale = await customer('stale@example.test', monthsAgo(7), null);
    const recent = await customer('recent@example.test', monthsAgo(2), null);
    const used = await customer('used@example.test', monthsAgo(9), monthsAgo(8));
    const result = await deleteUnusedAccounts(new Date(), { dryRun: false });
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(await prisma.user.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: recent.id } })).not.toBeNull();
    expect(await prisma.user.findUnique({ where: { id: used.id } })).not.toBeNull();
    // Staff and vendors are never touched.
    expect(await prisma.user.findUnique({ where: { email: ACCOUNTS.vendorPending } })).not.toBeNull();
    // The deletion is logged without personal data.
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'account.delete_unused', entityId: stale.id } });
    expect(JSON.stringify(log)).not.toContain('stale@example.test');
  });

  it('reads the retention period from settings', async () => {
    await prisma.setting.update({ where: { key: 'retention.unused_account_months' }, data: { value: 12 } });
    const nine = await customer('nine.months@example.test', monthsAgo(9), null);
    await deleteUnusedAccounts(new Date(), { dryRun: false });
    expect(await prisma.user.findUnique({ where: { id: nine.id } })).not.toBeNull();
    await prisma.setting.update({ where: { key: 'retention.unused_account_months' }, data: { value: 6 } });
  });

  it('the job queue runs registered jobs and records schedules', async () => {
    const q = new InlineQueue();
    let ran = 0;
    await q.register('test.job', async () => {
      ran += 1;
    });
    await q.enqueue('test.job');
    await q.schedule('test.job', '30 2 * * *');
    expect(ran).toBe(1);
    expect(q.schedules.get('test.job')).toBe('30 2 * * *');
  });

  it('local storage keeps files inside its folder', async () => {
    const s = new LocalDiskStorage();
    const f = await s.put('private', 'docs', '../../evil name.pdf', Buffer.from('hello'), 'application/pdf');
    expect(f.key).toMatch(/^private\/docs\/[0-9a-f-]+\.pdf$/);
    expect(f.url).toBeNull();
    expect((await s.get(f.key)).toString()).toBe('hello');
    await expect(s.get('../../package.json')).rejects.toThrow();
    await s.delete(f.key);
  });

  it('encrypts sensitive values', () => {
    const c = encrypt('62812345678');
    expect(c).not.toContain('62812345678');
    expect(decrypt(c)).toBe('62812345678');
  });
});
