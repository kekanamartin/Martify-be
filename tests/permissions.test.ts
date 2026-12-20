import { routeRegistry } from '../src/lib/router';
import { ROLES } from '../src/rbac/permissions';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';

/** Endpoints any signed-in user may call because they only touch the caller's own session. */
const SELF_ONLY = ['POST /auth/logout', 'GET /auth/me', 'POST /auth/otp/send', 'POST /auth/otp/verify', 'POST /auth/password/change',
  // Each user's own in-app notifications (any role).
  'GET /notifications', 'POST /notifications/:id/read', 'POST /notifications/read-all'];

describe('roles and permissions', () => {
  const tokens: Record<string, string> = {};
  beforeAll(async () => {
    for (const [k, email] of Object.entries(ACCOUNTS)) tokens[k] = await login(email);
  });

  it('every endpoint declares an access policy, and admin/vendor/ops endpoints need a permission', () => {
    expect(routeRegistry.length).toBeGreaterThan(40);
    for (const r of routeRegistry) {
      expect(r.access, `${r.method} ${r.path}`).toBeTruthy();
      if (r.access === 'authenticated') expect(SELF_ONLY).toContain(`${r.method} ${r.path}`);
      if (/^\/(admin|vendor|ops|account)(\/|$)/.test(r.path)) expect(typeof r.access, `${r.method} ${r.path}`).toBe('object');
    }
  });

  it('the nine roles exist with the permissions from the specification', async () => {
    const roles = await prisma.role.findMany({ include: { permissions: { include: { permission: true } } } });
    expect(roles.map((r) => r.key).sort()).toEqual(Object.keys(ROLES).sort());
    const perms = (key: string) => roles.find((r) => r.key === key)!.permissions.map((p) => p.permission.key);
    expect(perms('MARKETPLACE_ADMIN')).toContain('vendors.review');
    expect(perms('MARKETPLACE_ADMIN')).not.toContain('settings.commercial.write');
    expect(perms('FINANCE_ADMIN')).toContain('settings.commercial.write');
    expect(perms('FINANCE_ADMIN')).not.toContain('vendors.review');
    expect(perms('CUSTOMER')).toEqual(['account.self', 'wallet.self']);
  });

  it('anonymous callers get 401 on protected endpoints', async () => {
    for (const path of ['/admin/vendors', '/vendor/products', '/account/addresses', '/ops/warehouse', '/admin/audit-logs']) {
      expect((await api().get(`${P}${path}`)).status, path).toBe(401);
    }
  });

  it('customers and vendors cannot use the admin dashboard', async () => {
    for (const who of ['customer', 'vendor', 'driver', 'warehouse']) {
      expect((await api().get(`${P}/admin/vendors`).set(bearer(tokens[who]))).status, who).toBe(403);
      expect((await api().get(`${P}/admin/dashboard`).set(bearer(tokens[who]))).status, who).toBe(403);
    }
  });

  it('each back-office role sees only its own areas', async () => {
    const check = async (who: string, path: string, status: number, method: 'get' | 'put' | 'post' = 'get', body?: object) => {
      const res = await api()[method](`${P}${path}`).set(bearer(tokens[who])).send(body);
      expect(res.status, `${who} ${method.toUpperCase()} ${path}`).toBe(status);
    };
    await check('marketplace', '/admin/vendors', 200);
    await check('marketplace', '/admin/audit-logs', 403);
    await check('marketplace', '/admin/staff', 403);
    await check('marketplace', '/admin/settings', 403, 'put', { values: { 'delivery.free_threshold': 900 } });
    await check('finance', '/admin/vendors', 200);
    await check('finance', '/admin/products', 403);
    await check('finance', '/admin/categories', 403);
    await check('super', '/admin/audit-logs', 200);
    await check('super', '/admin/staff', 200);
  });

  it('location staff only reach their assigned location', async () => {
    const wh = await api().get(`${P}/ops/warehouse`).set(bearer(tokens.warehouse));
    expect(wh.status).toBe(200);
    expect(wh.body.warehouse.code).toBe('WH-GP-01');
    expect((await api().get(`${P}/ops/dc`).set(bearer(tokens.warehouse))).status).toBe(403);
    expect((await api().get(`${P}/ops/dc`).set(bearer(tokens.dc))).body.dc.code).toBe('DC-GP-01');
    expect((await api().get(`${P}/ops/retail-point`).set(bearer(tokens.retail))).body.retailPoint.code).toBe('RP-GP-0001');
    expect((await api().get(`${P}/ops/warehouse`).set(bearer(tokens.retail))).status).toBe(403);
    expect((await api().get(`${P}/ops/delivery`).set(bearer(tokens.driver))).status).toBe(200);
    expect((await api().get(`${P}/admin/warehouses`).set(bearer(tokens.warehouse))).status).toBe(403);
  });

  it('vendors only see their own business data', async () => {
    const own = await api().get(`${P}/vendor/products`).set(bearer(tokens.vendor));
    expect(own.status).toBe(200);
    expect(own.body.items.length).toBeGreaterThan(0);
    // Tanner & Oak's product is invisible to Ubuntu Home & Tech, even by direct id.
    const other = await api().get(`${P}/vendor/products/full-grain-market-tote`).set(bearer(tokens.vendor));
    expect(other.status).toBe(404);
    const otherEdit = await api().put(`${P}/vendor/products/full-grain-market-tote`).set(bearer(tokens.vendor)).send({});
    expect([404, 422]).toContain(otherEdit.status);
    const me = await api().get(`${P}/vendor/me`).set(bearer(tokens.vendor));
    expect(me.body.storeName).toBe('Ubuntu Home & Tech');
    expect(JSON.stringify(me.body)).not.toMatch(/accountNumber|100000001/);
    // A customer is not a vendor.
    expect((await api().get(`${P}/vendor/me`).set(bearer(tokens.customer))).status).toBe(403);
  });

  it('a permission removed from a role stops working at once, and the change is audited', async () => {
    const before = await api().get(`${P}/admin/roles`).set(bearer(tokens.super));
    const mp = before.body.roles.find((r: { key: string }) => r.key === 'MARKETPLACE_ADMIN');
    const without = mp.permissions.filter((p: string) => p !== 'customers.read');
    await api().put(`${P}/admin/roles/MARKETPLACE_ADMIN/permissions`).set(bearer(tokens.super)).send({ permissions: without }).expect(200);
    expect((await api().get(`${P}/admin/customers`).set(bearer(tokens.marketplace))).status).toBe(403);
    await api().put(`${P}/admin/roles/MARKETPLACE_ADMIN/permissions`).set(bearer(tokens.super)).send({ permissions: mp.permissions }).expect(200);
    expect((await api().get(`${P}/admin/customers`).set(bearer(tokens.marketplace))).status).toBe(200);
    const log = await prisma.auditLog.findFirst({ where: { action: 'role.permissions.update' }, orderBy: { createdAt: 'desc' } });
    expect(log?.actorEmail).toBe(ACCOUNTS.super);
    expect(log?.before).toBeTruthy();
    expect(log?.after).toBeTruthy();
  });

  it('staff invited by the Super Admin must use 2FA and are audited', async () => {
    const res = await api()
      .post(`${P}/admin/staff`)
      .set(bearer(tokens.super))
      .send({ firstName: 'New', lastName: 'Manager', email: 'new.manager@martify.test', role: 'MARKETPLACE_ADMIN' });
    expect(res.status).toBe(201);
    expect(res.body.mustChangePassword).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'staff.create', entityId: res.body.id } })).toBe(1);
    expect((await api().post(`${P}/admin/staff`).set(bearer(tokens.marketplace)).send({ firstName: 'X', lastName: 'Y', email: 'x@martify.test', role: 'SUPER_ADMIN' })).status).toBe(403);
  });
});
