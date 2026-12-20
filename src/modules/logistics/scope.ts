import type { Request } from 'express';
import { prisma } from '../../lib/prisma';
import { forbidden, notFound } from '../../lib/errors';

/**
 * Which locations the signed-in person may work in. Admins with logistics.manage see everything;
 * warehouse, DC and Retail Point staff only see the location they are assigned to.
 */
export interface Scope {
  all: boolean;
  warehouseIds: string[];
  dcIds: string[];
  retailPointIds: string[];
}

export async function scopeFor(req: Request): Promise<Scope> {
  const user = req.user!;
  if (user.permissions.has('logistics.manage')) return { all: true, warehouseIds: [], dcIds: [], retailPointIds: [] };
  const [w, d, r] = await Promise.all([
    prisma.warehouseStaff.findMany({ where: { userId: user.id }, select: { warehouseId: true } }),
    prisma.dcStaff.findMany({ where: { userId: user.id }, select: { dcId: true } }),
    prisma.retailPointStaff.findMany({ where: { userId: user.id }, select: { retailPointId: true } }),
  ]);
  return { all: false, warehouseIds: w.map((x) => x.warehouseId), dcIds: d.map((x) => x.dcId), retailPointIds: r.map((x) => x.retailPointId) };
}

export const inWarehouse = (s: Scope, id: string | null | undefined) => !!id && (s.all || s.warehouseIds.includes(id));
export const inDc = (s: Scope, id: string | null | undefined) => !!id && (s.all || s.dcIds.includes(id));
export const inRetailPoint = (s: Scope, id: string | null | undefined) => !!id && (s.all || s.retailPointIds.includes(id));

/** Another warehouse's record is "not found", never "forbidden", so ids cannot be probed. */
export function requireWarehouse(s: Scope, id: string | null | undefined, what = 'Item') {
  if (!inWarehouse(s, id)) throw notFound(what);
}
export function requireDc(s: Scope, id: string | null | undefined, what = 'Item') {
  if (!inDc(s, id)) throw notFound(what);
}
export function requireRetailPoint(s: Scope, id: string | null | undefined, what = 'Item') {
  if (!inRetailPoint(s, id)) throw notFound(what);
}

/** A person who is not assigned to any warehouse (and is not an admin) has nothing to work on yet. */
export function needWarehouseAssignment(s: Scope) {
  if (!s.all && s.warehouseIds.length === 0) throw forbidden('You are not assigned to a warehouse yet. Ask an administrator.');
}
export function needDcAssignment(s: Scope) {
  if (!s.all && s.dcIds.length === 0) throw forbidden('You are not assigned to a distribution centre yet. Ask an administrator.');
}
export function needRetailPointAssignment(s: Scope) {
  if (!s.all && s.retailPointIds.length === 0) throw forbidden('You are not assigned to a Retail Point yet. Ask an administrator.');
}

/** Prisma filter for a warehouse id column. */
export const warehouseFilter = (s: Scope) => (s.all ? {} : { in: s.warehouseIds });
