import { conflict } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import type { Tx } from '../commerce/common';

export interface ChoiceLine {
  productId: string;
  name: string;
  quantity: number;
}

export interface WarehouseChoice {
  warehouseId: string;
  code: string;
  province: string;
  /** Why this warehouse: the customer's own province, a nearby one, or the one with the most stock. */
  reason: 'customer_province' | 'nearest_with_stock' | 'most_stock';
}

/**
 * Picks the one warehouse that fulfils a whole parcel. Order of preference (Settings):
 *  "nearest":    the customer's province first, then the nearest province (warehouse.province_proximity) that has every item.
 *  "most_stock": the warehouse with the most stock of these items.
 * A parcel is packed in one place, so a warehouse only qualifies if it can supply every line.
 */
export async function chooseWarehouse(tx: Tx, input: { province?: string | null; lines: ChoiceLine[] }): Promise<WarehouseChoice> {
  const s = await getSettings(['warehouse.choice_mode', 'warehouse.province_proximity']);
  const mode = String(s['warehouse.choice_mode'] ?? 'nearest');
  const proximity = (s['warehouse.province_proximity'] ?? {}) as Record<string, string[]>;

  // Same product on several lines (different options) needs the sum.
  const need = new Map<string, { name: string; qty: number }>();
  for (const l of input.lines) need.set(l.productId, { name: l.name, qty: (need.get(l.productId)?.qty ?? 0) + l.quantity });

  const warehouses = await tx.warehouse.findMany({ where: { active: true }, include: { province: true }, orderBy: { code: 'asc' } });
  const stock = await tx.inventory.findMany({ where: { productId: { in: [...need.keys()] }, warehouse: { active: true } } });
  const availableAt = (warehouseId: string, productId: string) =>
    stock.filter((r) => r.warehouseId === warehouseId && r.productId === productId).reduce((n, r) => n + Math.max(0, r.quantityOnHand - r.quantityReserved), 0);

  const candidates = warehouses
    .map((w) => ({ w, total: [...need.entries()].reduce((n, [pid]) => n + availableAt(w.id, pid), 0), ok: [...need.entries()].every(([pid, x]) => availableAt(w.id, pid) >= x.qty) }))
    .filter((c) => c.ok);

  if (!candidates.length) {
    // Say which item is the problem when one of them has no warehouse with enough on its own.
    for (const [pid, x] of need) {
      const best = Math.max(0, ...warehouses.map((w) => availableAt(w.id, pid)));
      if (best < x.qty) {
        throw conflict(best > 0 ? `Only ${best} of “${x.name}” left. Change the quantity and try again.` : `“${x.name}” has just sold out. Remove it from your cart to continue.`);
      }
    }
    throw conflict('These items cannot all be packed from the same warehouse right now. Try ordering them separately.');
  }

  const customerProvince = input.province
    ? warehouses.find((w) => w.province.name.toLowerCase() === input.province!.trim().toLowerCase())?.province ?? null
    : null;
  const order = customerProvince ? (proximity[customerProvince.code] ?? []) : [];
  const rank = (code: string) => {
    if (customerProvince && code === customerProvince.code) return -1;
    const i = order.indexOf(code);
    return i === -1 ? 1000 : i;
  };
  candidates.sort((a, b) =>
    mode === 'most_stock'
      ? b.total - a.total || a.w.code.localeCompare(b.w.code)
      : rank(a.w.province.code) - rank(b.w.province.code) || b.total - a.total || a.w.code.localeCompare(b.w.code));
  const best = candidates[0];
  const reason = mode === 'most_stock' ? 'most_stock' : customerProvince && best.w.province.code === customerProvince.code ? 'customer_province' : 'nearest_with_stock';
  return { warehouseId: best.w.id, code: best.w.code, province: best.w.province.name, reason };
}
