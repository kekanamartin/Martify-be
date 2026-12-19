import { perm } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { adminRouter as r } from './router';

/** Dashboard counts available in Module 1 (orders, money and logistics figures arrive later). */
r.get('/dashboard', perm('admin.dashboard'), asyncHandler(async (_req, res) => {
  const [vendors, products, customers, staff, warehouses, recent, pendingVendors] = await Promise.all([
    prisma.vendor.groupBy({ by: ['status'], _count: true }),
    prisma.product.groupBy({ by: ['status'], _count: true }),
    prisma.customer.count(),
    prisma.user.count({ where: { roles: { some: { role: { isStaff: true } } } } }),
    prisma.warehouse.count({ where: { active: true } }),
    prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 8 }),
    prisma.vendor.findMany({ where: { status: 'PENDING' }, orderBy: { submittedAt: 'asc' }, take: 5, select: { id: true, slug: true, businessName: true, submittedAt: true, applicationRef: true } }),
  ]);
  const by = (rows: { status: string; _count: number }[]) => Object.fromEntries(rows.map((x) => [x.status, x._count]));
  res.json({
    vendors: by(vendors),
    products: by(products),
    customers,
    staff,
    activeWarehouses: warehouses,
    pendingVendors,
    recentActivity: recent,
  });
}));

/** All locations (read only in Module 1; warehouse operations arrive in Module 3). */
r.get('/warehouses', perm('warehouses.read'), asyncHandler(async (_req, res) => {
  const rows = await prisma.warehouse.findMany({
    include: { province: true, staff: { include: { user: { select: { firstName: true, lastName: true, email: true } } } }, _count: { select: { storageLocations: true, inventory: true } } },
    orderBy: { code: 'asc' },
  });
  res.json({
    items: rows.map((w) => ({
      id: w.id,
      code: w.code,
      name: w.name,
      province: w.province.name,
      provinceCode: w.province.code,
      city: w.city,
      address: w.address,
      active: w.active,
      managers: w.staff.map((s) => ({ name: `${s.user.firstName} ${s.user.lastName}`, email: s.user.email, position: s.position })),
      storageLocations: w._count.storageLocations,
      stockLines: w._count.inventory,
    })),
  });
}));

r.get('/locations', perm('warehouses.read', 'staff.manage'), asyncHandler(async (_req, res) => {
  const [warehouses, dcs, retailPoints] = await Promise.all([
    prisma.warehouse.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } }),
    prisma.distributionCentre.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } }),
    prisma.retailPoint.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } }),
  ]);
  res.json({ warehouses, dcs, retailPoints });
}));
