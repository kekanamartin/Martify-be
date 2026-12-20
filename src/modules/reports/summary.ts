import { prisma } from '../../lib/prisma';
import { dateRange } from '../commerce/common';
import { fromCents } from '../commerce/pricing';
import { ACTIVE_STATUSES } from '../commerce/status';
import { runReport } from './engine';

/**
 * The figures at the top of the admin overview and the Finance dashboard, for a date range (South African dates).
 * Sales are delivered sales (the same figures as the sales reports); revenue is the Martify profit report.
 */
export async function dashboardFigures(from?: string, to?: string) {
  const range = dateRange(from, to);
  const created = range ? { createdAt: range } : {};
  const [sales, profit, orders, vendors, customers, newCustomers, retailPoints, stock, pendingShipments, pendingReturns, waitingPayout, paidPayout] = await Promise.all([
    runReport('sales-by-vendor', { from, to }),
    runReport('marketplace-profit', { from, to }),
    prisma.order.count({ where: { paymentState: { in: ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'] }, ...created } }),
    prisma.vendor.count({ where: { status: 'APPROVED' } }),
    prisma.customer.count(),
    prisma.customer.count({ where: created }),
    prisma.retailPoint.count({ where: { active: true } }),
    runReport('stock-value', {}),
    prisma.vendorOrder.count({ where: { status: { in: ACTIVE_STATUSES } } }),
    prisma.returnRequest.count({ where: { status: { in: ['REQUESTED', 'APPROVED', 'IN_TRANSIT'] } } }),
    prisma.settlement.aggregate({ where: { status: { in: ['CREATED', 'APPROVED'] } }, _sum: { netAmount: true }, _count: true }),
    prisma.settlement.aggregate({ where: { status: 'PAID', ...(range ? { paidAt: range } : {}) }, _sum: { netAmount: true }, _count: true }),
  ]);
  return {
    from: from ?? null, to: to ?? null,
    sales: fromCents(Number(sales!.totals.net)), grossSales: fromCents(Number(sales!.totals.gross)), refunds: fromCents(Number(sales!.totals.refunds)), orders,
    activeVendors: vendors, customers, newCustomers, retailPoints,
    warehouseUnits: Number(stock!.totals.units), warehouseStockValue: fromCents(Number(stock!.totals.value)),
    pendingShipments, pendingReturns,
    settlementsWaiting: { count: waitingPayout._count, amount: Number(waitingPayout._sum.netAmount ?? 0) },
    settlementsPaid: { count: paidPayout._count, amount: Number(paidPayout._sum.netAmount ?? 0) },
    martifyRevenue: fromCents(Number(profit!.totals.amount)),
  };
}
