import { perm } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { adminRouter as r } from './router';
import type { PermissionKey } from '../../rbac/permissions';
import { toSaLocalInput } from '../../lib/datetime';
import { salesQuery, salesReport } from '../commerce/reports';
import { ACTIVE_STATUSES } from '../commerce/status';

/**
 * Admin dashboard. Each section is only included when the signed-in role may see that data
 * (a Finance Admin gets payments and sales but no vendor or product queues).
 */
r.get('/dashboard', perm('admin.dashboard'), asyncHandler(async (req, res) => {
  const can = (...keys: PermissionKey[]) => keys.some((k) => req.user!.permissions.has(k));
  const out: Record<string, unknown> = { sections: [] as string[] };
  const add = (name: string, value: unknown) => {
    out[name] = value;
    (out.sections as string[]).push(name);
  };
  const by = (rows: { status: string; _count: number }[]) => Object.fromEntries(rows.map((x) => [x.status, x._count]));
  const tasks: Promise<void>[] = [];

  if (can('vendors.read')) {
    tasks.push((async () => {
      const [vendors, pendingVendors] = await Promise.all([
        prisma.vendor.groupBy({ by: ['status'], _count: true }),
        prisma.vendor.findMany({ where: { status: 'PENDING' }, orderBy: { submittedAt: 'asc' }, take: 5, select: { id: true, slug: true, businessName: true, submittedAt: true, applicationRef: true } }),
      ]);
      add('vendors', by(vendors));
      add('pendingVendors', pendingVendors);
    })());
  }
  if (can('products.read')) tasks.push(prisma.product.groupBy({ by: ['status'], _count: true }).then((x) => add('products', by(x))));
  if (can('customers.read')) tasks.push(prisma.customer.count().then((n) => add('customers', n)));
  if (can('staff.read', 'staff.manage')) tasks.push(prisma.user.count({ where: { roles: { some: { role: { isStaff: true } } } } }).then((n) => add('staff', n)));
  if (can('warehouses.read')) tasks.push(prisma.warehouse.count({ where: { active: true } }).then((n) => add('activeWarehouses', n)));
  if (can('audit.read')) tasks.push(prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 8 }).then((x) => add('recentActivity', x)));
  if (can('orders.read', 'reports.read')) {
    tasks.push((async () => {
      const now = new Date();
      const today = toSaLocalInput(now).slice(0, 10);
      const monthAgo = toSaLocalInput(new Date(now.getTime() - 29 * 86_400_000)).slice(0, 10);
      const [todayReport, monthReport, active, awaiting, toPick] = await Promise.all([
        salesReport(salesQuery.parse({ from: today, to: today, groupBy: 'day' })),
        salesReport(salesQuery.parse({ from: monthAgo, to: today, groupBy: 'day' })),
        prisma.vendorOrder.count({ where: { status: { in: ACTIVE_STATUSES } } }),
        prisma.vendorOrder.count({ where: { status: 'AWAITING_VENDOR_PROCESSING' } }),
        prisma.vendorOrder.count({ where: { fulfilment: 'WAREHOUSE', status: { in: ['PAYMENT_CONFIRMED', 'PICKING'] } } }),
      ]);
      add('sales', {
        today: { orders: todayReport.totals.orders, parcels: todayReport.totals.parcels, netSales: todayReport.totals.netSales },
        last30Days: { orders: monthReport.totals.orders, parcels: monthReport.totals.parcels, netSales: monthReport.totals.netSales, commission: monthReport.totals.commission },
        parcelsInProgress: active, awaitingVendor: awaiting, warehouseToPick: toPick,
      });
    })());
  }
  if (can('payments.read')) {
    tasks.push((async () => {
      const since = new Date(Date.now() - 7 * 86_400_000);
      const [failed, pendingRefunds] = await Promise.all([
        prisma.payment.count({ where: { status: 'FAILED', createdAt: { gte: since } } }),
        prisma.refund.count({ where: { status: { in: ['PENDING', 'FAILED'] } } }),
      ]);
      add('payments', { failedLast7Days: failed, refundsToCheck: pendingRefunds });
    })());
  }
  if (can('support.manage')) tasks.push(prisma.supportTicket.count({ where: { status: 'OPEN' } }).then((n) => add('openTickets', n)));
  if (can('reviews.moderate')) tasks.push(prisma.productReview.count({ where: { status: 'PENDING' } }).then((n) => add('reviewsWaiting', n)));
  await Promise.all(tasks);
  res.json(out);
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
