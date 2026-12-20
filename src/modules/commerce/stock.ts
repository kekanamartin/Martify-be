import type { FulfilmentMethod, StockReservation } from '@prisma/client';
import { conflict } from '../../lib/errors';
import type { Tx } from './common';

/**
 * Stock reservation. Every change is a single conditional UPDATE, so two checkouts can never
 * take the same unit (the database also refuses negative stock with CHECK constraints).
 *  - Vendor-held stock: products.stock_quantity is reduced at checkout and given back on release.
 *  - Warehouse stock: inventory.quantity_reserved is raised at checkout and lowered on release;
 *    quantity_on_hand only drops when the item is picked (Module 3).
 */

export interface ReserveInput {
  orderId: string;
  vendorOrderId: string;
  orderItemId: string;
  productId: string;
  productName: string;
  fulfilment: FulfilmentMethod;
  quantity: number;
  /** Customer's province name, to prefer the warehouse in that province (only used when no warehouse is given). */
  province?: string | null;
  /** The warehouse chosen for the whole parcel (logistics/warehouse-choice.ts). Warehouse stock is only taken from here. */
  warehouseId?: string | null;
  expiresAt: Date;
}

const outOfStock = (name: string, available: number) =>
  conflict(available > 0 ? `Only ${available} of “${name}” left. Change the quantity and try again.` : `“${name}” has just sold out. Remove it from your cart to continue.`);

/** Reserves stock for one order line. Returns the warehouse used (null for vendor-held stock). */
export async function reserveLine(tx: Tx, r: ReserveInput): Promise<{ warehouseId: string | null }> {
  if (r.fulfilment === 'VENDOR') {
    const { count } = await tx.product.updateMany({ where: { id: r.productId, stockQuantity: { gte: r.quantity } }, data: { stockQuantity: { decrement: r.quantity } } });
    if (count !== 1) {
      const p = await tx.product.findUnique({ where: { id: r.productId }, select: { stockQuantity: true } });
      throw outOfStock(r.productName, p?.stockQuantity ?? 0);
    }
    await tx.stockReservation.create({ data: { orderId: r.orderId, vendorOrderId: r.vendorOrderId, orderItemId: r.orderItemId, productId: r.productId, quantity: r.quantity, expiresAt: r.expiresAt } });
    return { warehouseId: null };
  }

  // Warehouse stock: the customer's province first, then any active warehouse, one warehouse per line.
  const rows = await tx.inventory.findMany({
    where: { productId: r.productId, warehouse: { active: true }, ...(r.warehouseId ? { warehouseId: r.warehouseId } : {}) },
    include: { warehouse: { include: { province: true } } },
    orderBy: { updatedAt: 'asc' },
  });
  const byWarehouse = new Map<string, typeof rows>();
  for (const row of rows) byWarehouse.set(row.warehouseId, [...(byWarehouse.get(row.warehouseId) ?? []), row]);
  const candidates = [...byWarehouse.entries()]
    .map(([warehouseId, list]) => ({ warehouseId, list, available: list.reduce((s, i) => s + Math.max(0, i.quantityOnHand - i.quantityReserved), 0), local: list[0].warehouse.province.name === r.province }))
    .sort((a, b) => Number(b.local) - Number(a.local) || b.available - a.available);
  const best = candidates.find((c) => c.available >= r.quantity);
  if (!best) throw outOfStock(r.productName, Math.max(0, ...candidates.map((c) => c.available)));

  let remaining = r.quantity;
  for (const row of best.list) {
    while (remaining > 0) {
      const fresh = await tx.inventory.findUniqueOrThrow({ where: { id: row.id } });
      const take = Math.min(remaining, fresh.quantityOnHand - fresh.quantityReserved);
      if (take <= 0) break;
      const updated = await tx.$executeRaw`UPDATE "inventory" SET "quantity_reserved" = "quantity_reserved" + ${take}, "updated_at" = NOW() WHERE "id" = ${row.id}::uuid AND "quantity_on_hand" - "quantity_reserved" >= ${take}`;
      if (updated !== 1) continue; // someone else reserved in between: read again
      await tx.stockReservation.create({ data: { orderId: r.orderId, vendorOrderId: r.vendorOrderId, orderItemId: r.orderItemId, productId: r.productId, inventoryId: row.id, quantity: take, expiresAt: r.expiresAt } });
      remaining -= take;
    }
    if (remaining === 0) break;
  }
  if (remaining > 0) throw outOfStock(r.productName, r.quantity - remaining);
  return { warehouseId: best.warehouseId };
}

/**
 * Gives reserved stock back. Each reservation is released at most once (the status check is part
 * of the update), so a late PayFast notification and the expiry job cannot both release it.
 * With restock=false the reservation is closed without returning stock (vendor says it is out of stock).
 */
export async function releaseReservations(tx: Tx, reservations: StockReservation[], reason: string, { restock = true } = {}) {
  let released = 0;
  for (const res of reservations) {
    const { count } = await tx.stockReservation.updateMany({
      where: { id: res.id, status: { in: ['ACTIVE', 'COMMITTED'] } },
      data: { status: 'RELEASED', releasedAt: new Date(), releaseReason: reason },
    });
    if (count !== 1) continue;
    released += 1;
    if (!restock) continue;
    if (res.inventoryId) {
      await tx.$executeRaw`UPDATE "inventory" SET "quantity_reserved" = GREATEST(0, "quantity_reserved" - ${res.quantity}), "updated_at" = NOW() WHERE "id" = ${res.inventoryId}::uuid`;
    } else {
      await tx.product.update({ where: { id: res.productId }, data: { stockQuantity: { increment: res.quantity } } });
    }
  }
  return released;
}

/** Releases part of a line's reservations (used when some units of a line are cancelled). */
export async function releaseQuantity(tx: Tx, orderItemId: string, quantity: number, reason: string, { restock = true } = {}) {
  const list = await tx.stockReservation.findMany({ where: { orderItemId, status: { in: ['ACTIVE', 'COMMITTED'] } }, orderBy: { createdAt: 'desc' } });
  let left = quantity;
  for (const res of list) {
    if (left <= 0) break;
    if (res.quantity <= left) {
      await releaseReservations(tx, [res], reason, { restock });
      left -= res.quantity;
    } else {
      // Split: keep the rest reserved, release `left` units.
      const { count } = await tx.stockReservation.updateMany({ where: { id: res.id, status: res.status, quantity: res.quantity }, data: { quantity: res.quantity - left } });
      if (count !== 1) continue;
      const part = await tx.stockReservation.create({ data: { orderId: res.orderId, vendorOrderId: res.vendorOrderId, orderItemId: res.orderItemId, productId: res.productId, inventoryId: res.inventoryId, quantity: left, status: res.status, expiresAt: res.expiresAt } });
      await releaseReservations(tx, [part], reason, { restock });
      left = 0;
    }
  }
}

/** Payment confirmed: held stock stays allocated to the order (no expiry). */
export async function commitReservations(tx: Tx, orderId: string) {
  await tx.stockReservation.updateMany({ where: { orderId, status: 'ACTIVE' }, data: { status: 'COMMITTED' } });
}
