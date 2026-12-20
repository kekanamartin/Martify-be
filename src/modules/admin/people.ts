import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors';
import { randomPassword } from '../../lib/crypto';
import { audit } from '../../services/audit';
import { email as mailer, templates } from '../../services/email';
import { ROLES, ROLE_KEYS, PERMISSIONS, type RoleKey } from '../../rbac/permissions';
import { hashPassword, normaliseMobile } from '../auth/service';
import { email, saMobile } from '../auth/schemas';
import { adminRouter as r } from './router';

const pageSchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DISABLED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const searchWhere = (q?: string): Prisma.UserWhereInput =>
  q ? { OR: [{ email: { contains: q, mode: 'insensitive' } }, { firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }, { mobile: { contains: q } }] } : {};

// ───────────────────────────── customers

r.get('/customers', perm('customers.read'), validate(pageSchema, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof pageSchema>;
  const where: Prisma.UserWhereInput = { AND: [{ customer: { isNot: null } }, searchWhere(q.q), q.status ? { status: q.status } : {}] };
  const [total, rows] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, include: { customer: { include: { _count: { select: { addresses: true } } } } }, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(
    pageOf(
      rows.map((u) => ({
        id: u.id,
        name: `${u.firstName} ${u.lastName}`,
        email: u.email,
        mobile: u.mobile,
        status: u.status,
        emailVerified: Boolean(u.emailVerifiedAt),
        mobileVerified: Boolean(u.mobileVerifiedAt),
        marketingConsent: u.marketingConsent,
        joined: u.createdAt,
        lastLoginAt: u.lastLoginAt,
        addresses: u.customer?._count.addresses ?? 0,
        // Orders and wallet balances are added by Modules 2 and 4.
        orders: 0,
        spend: 0,
      })),
      total,
      q.page,
      q.pageSize,
    ),
  );
}));

r.patch('/customers/:id/status', perm('customers.manage'), validate(z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']), reason: z.string().trim().max(300).optional() })), asyncHandler(async (req, res) => {
  const u = await prisma.user.findFirst({ where: { id: String(req.params.id), customer: { isNot: null } } });
  if (!u) throw notFound('Customer');
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: u.id }, data: { status: req.body.status } });
    if (req.body.status !== 'ACTIVE') await tx.userSession.updateMany({ where: { userId: u.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(req, 'customer.status', 'user', u.id, { status: u.status }, { status: req.body.status, reason: req.body.reason }, tx);
  });
  res.json({ id: u.id, status: req.body.status });
}));

// ───────────────────────────── staff and permissions

const STAFF_ASSIGNABLE: RoleKey[] = ['SUPER_ADMIN', 'MARKETPLACE_ADMIN', 'FINANCE_ADMIN', 'WAREHOUSE_MANAGER', 'WAREHOUSE_PICKER', 'WAREHOUSE_RECEIVER', 'DC_MANAGER', 'RETAIL_POINT_OPERATOR', 'DELIVERY_PARTNER'];

const staffInclude = {
  roles: { include: { role: true } },
  warehouseStaff: { include: { warehouse: { select: { id: true, code: true, name: true } } } },
  dcStaff: { include: { dc: { select: { id: true, code: true, name: true } } } },
  retailPointStaff: { include: { retailPoint: { select: { id: true, code: true, name: true } } } },
} satisfies Prisma.UserInclude;

type StaffRow = Prisma.UserGetPayload<{ include: typeof staffInclude }>;

const staffView = (u: StaffRow) => ({
  id: u.id,
  name: `${u.firstName} ${u.lastName}`,
  firstName: u.firstName,
  lastName: u.lastName,
  email: u.email,
  mobile: u.mobile,
  status: u.status,
  roles: u.roles.map((r0) => r0.role.key),
  roleNames: u.roles.map((r0) => r0.role.name),
  assignment: [...u.warehouseStaff.map((s) => s.warehouse), ...u.dcStaff.map((s) => s.dc), ...u.retailPointStaff.map((s) => s.retailPoint)][0] ?? null,
  lastLoginAt: u.lastLoginAt,
  mustChangePassword: u.mustChangePassword,
  createdAt: u.createdAt,
});

r.get('/staff', perm('staff.read', 'staff.manage'), validate(pageSchema, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof pageSchema>;
  const where: Prisma.UserWhereInput = { AND: [{ roles: { some: { role: { key: { in: STAFF_ASSIGNABLE } } } } }, searchWhere(q.q), q.status ? { status: q.status } : {}] };
  const [total, rows] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, include: staffInclude, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows.map(staffView), total, q.page, q.pageSize));
}));

/** Roles with their permissions (the live, database copy). */
r.get('/roles', perm('staff.read', 'staff.manage'), asyncHandler(async (_req, res) => {
  const roles = await prisma.role.findMany({ include: { permissions: { include: { permission: true } }, _count: { select: { users: true } } } });
  const order = (k: string) => ROLE_KEYS.indexOf(k as RoleKey);
  res.json({
    roles: roles.sort((a, b) => order(a.key) - order(b.key)).map((ro) => ({ id: ro.id, key: ro.key, name: ro.name, description: ro.description, isStaff: ro.isStaff, users: ro._count.users, permissions: ro.permissions.map((p) => p.permission.key).sort() })),
    permissions: Object.entries(PERMISSIONS).map(([key, v]) => ({ key, ...v })),
    assignable: STAFF_ASSIGNABLE,
  });
}));

/** The Super Admin can change which permissions a role has. The Super Admin role itself always keeps everything. */
r.put('/roles/:key/permissions', perm('staff.manage'), validate(z.object({ permissions: z.array(z.string()) })), asyncHandler(async (req, res) => {
  const role = await prisma.role.findUnique({ where: { key: String(req.params.key) }, include: { permissions: { include: { permission: true } } } });
  if (!role) throw notFound('Role');
  if (role.key === 'SUPER_ADMIN') throw forbidden('The Super Admin role always has every permission.');
  const unknown = (req.body.permissions as string[]).filter((p) => !(p in PERMISSIONS));
  if (unknown.length) throw unprocessable(`Unknown permissions: ${unknown.join(', ')}`);
  const perms = await prisma.permission.findMany({ where: { key: { in: req.body.permissions } } });
  await prisma.$transaction(async (tx) => {
    await tx.rolePermission.deleteMany({ where: { roleId: role.id } });
    await tx.rolePermission.createMany({ data: perms.map((p) => ({ roleId: role.id, permissionId: p.id })) });
    await audit(req, 'role.permissions.update', 'role', role.id, { permissions: role.permissions.map((p) => p.permission.key).sort() }, { permissions: perms.map((p) => p.key).sort() }, tx);
  });
  res.json({ key: role.key, permissions: perms.map((p) => p.key).sort() });
}));

const assignmentSchema = z
  .object({ warehouseId: z.string().uuid().optional(), dcId: z.string().uuid().optional(), retailPointId: z.string().uuid().optional() })
  .optional();

const inviteSchema = z.object({
  firstName: z.string().trim().min(1, 'Required.').max(80),
  lastName: z.string().trim().min(1, 'Required.').max(80),
  email,
  mobile: saMobile.optional(),
  role: z.enum(STAFF_ASSIGNABLE as [RoleKey, ...RoleKey[]]),
  assignment: assignmentSchema,
});

async function applyAssignment(tx: Prisma.TransactionClient, userId: string, role: RoleKey, a: z.infer<typeof assignmentSchema>) {
  await tx.warehouseStaff.deleteMany({ where: { userId } });
  await tx.dcStaff.deleteMany({ where: { userId } });
  await tx.retailPointStaff.deleteMany({ where: { userId } });
  if (role === 'WAREHOUSE_MANAGER' || role === 'WAREHOUSE_PICKER' || role === 'WAREHOUSE_RECEIVER') {
    if (!a?.warehouseId) throw unprocessable('Choose the warehouse this person works in.', { fields: { 'assignment.warehouseId': 'Required.' } });
    await tx.warehouseStaff.create({ data: { userId, warehouseId: a.warehouseId, position: role === 'WAREHOUSE_PICKER' ? 'Picker / packer' : role === 'WAREHOUSE_RECEIVER' ? 'Receiver' : 'Manager' } });
  }
  if (role === 'DC_MANAGER') {
    if (!a?.dcId) throw unprocessable('Choose the distribution centre.', { fields: { 'assignment.dcId': 'Required.' } });
    await tx.dcStaff.create({ data: { userId, dcId: a.dcId } });
  }
  if (role === 'RETAIL_POINT_OPERATOR') {
    if (!a?.retailPointId) throw unprocessable('Choose the Retail Point.', { fields: { 'assignment.retailPointId': 'Required.' } });
    await tx.retailPointStaff.create({ data: { userId, retailPointId: a.retailPointId } });
  }
  if (role === 'DELIVERY_PARTNER') await tx.deliveryPartner.upsert({ where: { userId }, update: {}, create: { userId } });
}

/** Creates a staff account with a temporary password sent by email. Every sign-in needs a 2FA code. */
r.post('/staff', perm('staff.manage'), validate(inviteSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof inviteSchema>;
  if (await prisma.user.findUnique({ where: { email: b.email } })) throw conflict('A user with this email already exists.');
  const temp = randomPassword();
  const user = await prisma.$transaction(async (tx) => {
    const u = await tx.user.create({
      data: { email: b.email, mobile: normaliseMobile(b.mobile), firstName: b.firstName, lastName: b.lastName, passwordHash: await hashPassword(temp), mustChangePassword: true, twoFactorEnabled: true, emailVerifiedAt: new Date() },
    });
    const role = await tx.role.findUniqueOrThrow({ where: { key: b.role } });
    await tx.userRole.create({ data: { userId: u.id, roleId: role.id } });
    await applyAssignment(tx, u.id, b.role, b.assignment);
    await audit(req, 'staff.create', 'user', u.id, null, { email: u.email, role: b.role, assignment: b.assignment ?? null }, tx);
    return u;
  });
  await mailer.send({ to: user.email, ...templates.staffInvite(user.firstName, ROLES[b.role].name, temp) });
  res.status(201).json(staffView(await prisma.user.findUniqueOrThrow({ where: { id: user.id }, include: staffInclude })));
}));

const updateStaffSchema = z.object({
  role: z.enum(STAFF_ASSIGNABLE as [RoleKey, ...RoleKey[]]).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DISABLED']).optional(),
  assignment: assignmentSchema,
});

r.patch('/staff/:id', perm('staff.manage'), validate(updateStaffSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof updateStaffSchema>;
  const before = await prisma.user.findUnique({ where: { id: String(req.params.id) }, include: staffInclude });
  if (!before) throw notFound('Staff member');
  if (before.id === req.user!.id && (b.status && b.status !== 'ACTIVE')) throw forbidden('You cannot suspend your own account.');
  const wasSuper = before.roles.some((x) => x.role.key === 'SUPER_ADMIN');
  if (wasSuper && ((b.role && b.role !== 'SUPER_ADMIN') || (b.status && b.status !== 'ACTIVE'))) {
    const supers = await prisma.user.count({ where: { status: 'ACTIVE', roles: { some: { role: { key: 'SUPER_ADMIN' } } } } });
    if (supers <= 1) throw conflict('Martify must keep at least one active Super Admin.');
  }
  await prisma.$transaction(async (tx) => {
    if (b.role) {
      const staffRoles = await tx.role.findMany({ where: { key: { in: STAFF_ASSIGNABLE } } });
      await tx.userRole.deleteMany({ where: { userId: before.id, roleId: { in: staffRoles.map((x) => x.id) } } });
      await tx.userRole.create({ data: { userId: before.id, roleId: staffRoles.find((x) => x.key === b.role)!.id } });
    }
    const role = (b.role ?? before.roles.find((x) => STAFF_ASSIGNABLE.includes(x.role.key as RoleKey))?.role.key) as RoleKey;
    if (b.role || b.assignment) await applyAssignment(tx, before.id, role, b.assignment);
    if (b.status) {
      await tx.user.update({ where: { id: before.id }, data: { status: b.status } });
      if (b.status !== 'ACTIVE') await tx.userSession.updateMany({ where: { userId: before.id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    const after = await tx.user.findUniqueOrThrow({ where: { id: before.id }, include: staffInclude });
    await audit(req, 'staff.update', 'user', before.id, staffView(before), staffView(after), tx);
  });
  res.json(staffView(await prisma.user.findUniqueOrThrow({ where: { id: before.id }, include: staffInclude })));
}));

// ───────────────────────────── audit log

const auditSchema = z.object({
  q: z.string().trim().max(100).optional(),
  entityType: z.string().max(60).optional(),
  action: z.string().max(80).optional(),
  actorId: z.string().uuid().optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

r.get('/audit-logs', perm('audit.read'), validate(auditSchema, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof auditSchema>;
  const where: Prisma.AuditLogWhereInput = {
    ...(q.entityType ? { entityType: q.entityType } : {}),
    ...(q.action ? { action: { startsWith: q.action } } : {}),
    ...(q.actorId ? { actorId: q.actorId } : {}),
    ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lt: new Date(new Date(q.to).getTime() + 86400000) } : {}) } } : {}),
    ...(q.q ? { OR: [{ actorEmail: { contains: q.q, mode: 'insensitive' } }, { action: { contains: q.q, mode: 'insensitive' } }, { entityId: { contains: q.q } }] } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json(pageOf(rows, total, q.page, q.pageSize));
}));
