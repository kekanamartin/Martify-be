import type { Prisma } from '@prisma/client';
import { num } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { conflict } from '../../lib/errors';
import type { Tx } from '../commerce/common';

export const productBrief = { select: { id: true, slug: true, name: true, sku: true, barcode: true, martifyCode: true, weightKg: true, vendorId: true } } satisfies Prisma.ProductDefaultArgs;

export const variantLabel = (v: { options: unknown } | null | undefined) => (v ? Object.values(v.options as Record<string, string>).join(' / ') : null);

export const itemBrief = (p: { id: string; slug: string; name: string; sku: string; barcode: string | null; martifyCode: string | null }, v?: { id: string; sku: string; barcode: string | null; martifyCode: string | null; options: unknown } | null) => ({
  productId: p.id, productSlug: p.slug, name: p.name, option: variantLabel(v), variantId: v?.id ?? null,
  sku: v?.sku ?? p.sku, barcode: v?.barcode ?? p.barcode, martifyCode: v?.martifyCode ?? p.martifyCode,
});

/**
 * Takes units out of a warehouse's bins, fullest available bin first. Returns the bins used so the ledger
 * can record each one. Fails when the warehouse does not have that many unreserved units.
 */
export async function planTake(tx: Tx, warehouseId: string, productId: string, variantId: string | null, qty: number) {
  const rows = await tx.inventory.findMany({ where: { warehouseId, productId, variantId }, include: { storageLocation: true } });
  const ranked = rows.map((r) => ({ r, free: r.quantityOnHand - r.quantityReserved })).filter((x) => x.free > 0).sort((a, b) => b.free - a.free);
  const total = ranked.reduce((n, x) => n + x.free, 0);
  if (total < qty) throw conflict(`Only ${total} unreserved unit(s) are available; ${qty} are needed.`);
  const plan: { inventoryId: string; locationId: string | null; take: number }[] = [];
  let left = qty;
  for (const { r, free } of ranked) {
    if (left <= 0) break;
    const take = Math.min(left, free);
    plan.push({ inventoryId: r.id, locationId: r.storageLocationId, take });
    left -= take;
  }
  return plan;
}

/** Stock on its way: units sent by a source warehouse and not yet received (or reported damaged) at the destination. */
export async function inTransitUnits(warehouseIds?: string[]) {
  const items = await prisma.stockTransferItem.findMany({
    where: { transfer: { status: 'IN_TRANSIT', ...(warehouseIds ? { OR: [{ fromWarehouseId: { in: warehouseIds } }, { toWarehouseId: { in: warehouseIds } }] } : {}) } },
    include: { transfer: { select: { id: true, reference: true, fromWarehouseId: true, toWarehouseId: true } } },
  });
  return items.map((i) => ({ transferId: i.transfer.id, reference: i.transfer.reference, fromWarehouseId: i.transfer.fromWarehouseId, toWarehouseId: i.transfer.toWarehouseId, productId: i.productId, variantId: i.variantId, units: i.dispatchedQty - i.receivedQty - i.damagedQty }));
}

export const decimalNum = num;
