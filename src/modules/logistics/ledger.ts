import { conflict, unprocessable } from '../../lib/errors';
import type { Actor, Tx } from '../commerce/common';

/**
 * The stock ledger. Every change to warehouse stock goes through moveStock(), which changes the
 * counter with one conditional UPDATE (never below zero, never below what is reserved for orders)
 * and writes an append-only InventoryMovement with the quantity before and after.
 */
export type MovementType = 'receipt' | 'transfer_out' | 'transfer_in' | 'pick' | 'adjustment' | 'return' | 'damage';

export interface MoveInput {
  warehouseId: string;
  productId: string;
  variantId?: string | null;
  /** Bin the stock sits in (null = no bin recorded). */
  locationId?: string | null;
  /** Specific inventory row; used by picking so the reserved row is the one that is reduced. */
  inventoryId?: string | null;
  delta: number;
  type: MovementType;
  bucket?: 'ON_HAND' | 'DAMAGED';
  reference?: string | null;
  reason?: string | null;
  note?: string | null;
  actor: Actor;
  /** Picking: the units were reserved for an order, so the reserved counter drops by the same amount. */
  consumeReserved?: boolean;
}

export async function moveStock(tx: Tx, m: MoveInput) {
  if (!Number.isInteger(m.delta) || m.delta === 0) throw unprocessable('The quantity must be a whole number above zero.');
  const bucket = m.bucket ?? 'ON_HAND';
  let row = m.inventoryId
    ? await tx.inventory.findUnique({ where: { id: m.inventoryId } })
    : await tx.inventory.findFirst({ where: { warehouseId: m.warehouseId, productId: m.productId, variantId: m.variantId ?? null, storageLocationId: m.locationId ?? null } });
  if (!row) {
    if (m.delta < 0) throw conflict('There is no stock to take from this place.');
    row = await tx.inventory.create({ data: { warehouseId: m.warehouseId, productId: m.productId, variantId: m.variantId ?? null, storageLocationId: m.locationId ?? null } });
  }
  let after: number;
  if (bucket === 'DAMAGED') {
    const res = await tx.$queryRaw<{ q: number }[]>`UPDATE "inventory" SET "quantity_damaged" = "quantity_damaged" + ${m.delta}, "updated_at" = NOW() WHERE "id" = ${row.id}::uuid AND "quantity_damaged" + ${m.delta} >= 0 RETURNING "quantity_damaged" AS q`;
    if (!res.length) throw conflict('There are not enough damaged units to remove.');
    after = Number(res[0].q);
  } else if (m.consumeReserved) {
    const res = await tx.$queryRaw<{ q: number }[]>`UPDATE "inventory" SET "quantity_on_hand" = "quantity_on_hand" + ${m.delta}, "quantity_reserved" = GREATEST(0, "quantity_reserved" + ${m.delta}), "updated_at" = NOW() WHERE "id" = ${row.id}::uuid AND "quantity_on_hand" + ${m.delta} >= 0 RETURNING "quantity_on_hand" AS q`;
    if (!res.length) throw conflict('The shelf has fewer units than the order needs. Report a stock problem.');
    after = Number(res[0].q);
  } else {
    // Stock reserved for customers cannot be removed by an adjustment or a transfer.
    const res = await tx.$queryRaw<{ q: number }[]>`UPDATE "inventory" SET "quantity_on_hand" = "quantity_on_hand" + ${m.delta}, "updated_at" = NOW() WHERE "id" = ${row.id}::uuid AND "quantity_on_hand" + ${m.delta} >= "quantity_reserved" RETURNING "quantity_on_hand" AS q`;
    if (!res.length) throw conflict('That would take stock that is already reserved for customer orders.');
    after = Number(res[0].q);
  }
  const mv = await tx.inventoryMovement.create({
    data: {
      warehouseId: m.warehouseId, productId: m.productId, variantId: m.variantId ?? null, storageLocationId: row.storageLocationId,
      quantity: m.delta, type: m.type, bucket, quantityBefore: after - m.delta, quantityAfter: after,
      reference: m.reference ?? null, reason: m.reason ?? null, note: m.note ?? null, createdById: m.actor.id, createdByRole: m.actor.role,
    },
  });
  return { inventoryId: row.id, before: after - m.delta, after, movementId: mv.id };
}

/** Units that can still be promised to customers: on hand minus reserved. */
export async function availableAt(tx: Tx, warehouseId: string, productId: string, variantId?: string | null) {
  const rows = await tx.inventory.findMany({ where: { warehouseId, productId, ...(variantId !== undefined ? { variantId } : {}) } });
  return rows.reduce((n, r) => n + Math.max(0, r.quantityOnHand - r.quantityReserved), 0);
}
