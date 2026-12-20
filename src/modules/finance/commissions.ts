import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { formatSaDateTime } from '../../lib/datetime';
import type { Actor, Tx } from '../commerce/common';
import { fromCents, toCents, vatIncluded } from '../commerce/pricing';

/**
 * Commission rules are effective-dated and never edited: a change closes the old rule and opens a new one,
 * so the rate that applied on any past date can always be found. Order of precedence:
 *   vendor + category, vendor (all categories), category, then the default rate in Settings.
 */

type Db = Tx | typeof prisma;

export interface RuleHit { ruleId: string | null; ratePct: number; label: string; source: 'VENDOR_CATEGORY' | 'VENDOR' | 'CATEGORY' | 'DEFAULT' }

/** Walks up to the top-level category (rules are set on top-level categories). */
export async function topCategoryId(db: Db, categoryId: string) {
  let c = await db.category.findUnique({ where: { id: categoryId }, select: { id: true, parentId: true } });
  const seen = new Set<string>();
  while (c?.parentId && !seen.has(c.id)) {
    seen.add(c.id);
    c = await db.category.findUnique({ where: { id: c.parentId }, select: { id: true, parentId: true } });
  }
  return c?.id ?? categoryId;
}

const active = (at: Date): Prisma.CommissionRuleWhereInput => ({ effectiveFrom: { lte: at }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] });

/** The rule that applies to this vendor and category on this date. */
export async function findRule(db: Db, vendorId: string, categoryId: string, at: Date): Promise<RuleHit> {
  const top = await topCategoryId(db, categoryId);
  const rules = await db.commissionRule.findMany({ where: { ...active(at), OR: [{ vendorId, categoryId: top }, { vendorId, categoryId: null }, { vendorId: null, categoryId: top }] }, include: { category: { select: { name: true } } }, orderBy: { effectiveFrom: 'desc' } });
  const pick = (f: (r: (typeof rules)[number]) => boolean) => rules.find(f);
  const when = (r: { effectiveFrom: Date }) => formatSaDateTime(r.effectiveFrom).slice(0, 11);
  const vc = pick((r) => r.vendorId === vendorId && r.categoryId === top);
  if (vc) return { ruleId: vc.id, ratePct: Number(vc.ratePct), source: 'VENDOR_CATEGORY', label: `Vendor rate for ${vc.category?.name ?? 'this category'} from ${when(vc)}` };
  const v = pick((r) => r.vendorId === vendorId && r.categoryId === null);
  if (v) return { ruleId: v.id, ratePct: Number(v.ratePct), source: 'VENDOR', label: `Vendor rate from ${when(v)}` };
  const c = pick((r) => r.vendorId === null && r.categoryId === top);
  if (c) return { ruleId: c.id, ratePct: Number(c.ratePct), source: 'CATEGORY', label: `${c.category?.name ?? 'Category'} rate from ${when(c)}` };
  const s = await getSettings(['commission.default_rate']);
  return { ruleId: null, ratePct: Number(s['commission.default_rate'] ?? 0), source: 'DEFAULT', label: 'Default rate' };
}


/**
 * The words that explain which rate was used for an order line: the category rate with its start date (for example "Electronics rate from 01 Jan 2020"),
 * "Vendor rate ..." for an override, and "Default rate" only when the fallback rate really was used.
 */
export async function ruleLabelForItem(it: { commissionRuleId: string | null; categoryId: string; vendorOrderId: string; commissionRate: Prisma.Decimal | number }, orderDate: Date) {
  const rate = Number(it.commissionRate);
  if (it.commissionRuleId) {
    const rule = await prisma.commissionRule.findUnique({ where: { id: it.commissionRuleId }, include: { category: { select: { name: true } } } });
    if (rule) return { ruleId: rule.id, label: `${rule.vendorId ? (rule.category ? `Vendor rate for ${rule.category.name}` : 'Vendor rate') : `${rule.category?.name ?? 'Category'} rate`} from ${formatSaDateTime(rule.effectiveFrom).slice(0, 11)}` };
  }
  const vo = await prisma.vendorOrder.findUnique({ where: { id: it.vendorOrderId }, select: { vendorId: true } });
  if (vo) {
    const hit = await findRule(prisma, vo.vendorId, it.categoryId, orderDate);
    if (hit.source !== 'DEFAULT' && Math.abs(hit.ratePct - rate) < 0.005) return { ruleId: hit.ruleId, label: hit.label };
    if (hit.source === 'DEFAULT' || Math.abs(hit.ratePct - rate) >= 0.005) {
      const def = Number((await getSettings(['commission.default_rate']))['commission.default_rate'] ?? 0);
      if (Math.abs(def - rate) < 0.005) return { ruleId: null, label: 'Default rate' };
    }
  }
  return { ruleId: null, label: `Rate agreed at the time of the order (${rate}%)` };
}

/** Rewrites the wording of older commission lines that said "Default rate" although a category or vendor rate applied. Safe to repeat. */
export async function relabelCommissionEntries() {
  const entries = await prisma.commissionEntry.findMany({ where: { kind: 'SALE', OR: [{ ruleLabel: 'Default rate' }, { ruleId: null }] }, include: { orderItem: true, vendorOrder: { include: { order: { select: { createdAt: true } } } } } });
  let changed = 0;
  for (const e of entries) {
    const { ruleId, label } = await ruleLabelForItem({ commissionRuleId: e.ruleId ?? e.orderItem.commissionRuleId, categoryId: e.orderItem.categoryId, vendorOrderId: e.vendorOrderId, commissionRate: e.ratePct }, e.vendorOrder.order.createdAt);
    if (label !== e.ruleLabel) {
      await prisma.commissionEntry.update({ where: { id: e.id }, data: { ruleLabel: label, ruleId: ruleId ?? e.ruleId } });
      await prisma.commissionEntry.updateMany({ where: { orderItemId: e.orderItemId, kind: 'REVERSAL' }, data: { ruleLabel: label } });
      changed += 1;
    }
  }
  return changed;
}

/** Loads every top-level rule once, for pricing a whole cart quickly. */
export async function ruleResolver(at: Date) {
  const [cats, rules, s] = await Promise.all([
    prisma.category.findMany({ select: { id: true, parentId: true, name: true } }),
    prisma.commissionRule.findMany({ where: active(at), include: { category: { select: { name: true } } } }),
    getSettings(['commission.default_rate']),
  ]);
  const byId = new Map(cats.map((c) => [c.id, c]));
  const def = Number(s['commission.default_rate'] ?? 0);
  return (vendorId: string, categoryId: string): RuleHit => {
    let c = byId.get(categoryId);
    while (c?.parentId) c = byId.get(c.parentId);
    const top = c?.id ?? categoryId;
    const hit = (r: (typeof rules)[number], source: RuleHit['source'], label: string): RuleHit => ({ ruleId: r.id, ratePct: Number(r.ratePct), source, label });
    const vc = rules.find((r) => r.vendorId === vendorId && r.categoryId === top);
    if (vc) return hit(vc, 'VENDOR_CATEGORY', `Vendor rate for ${vc.category?.name ?? 'this category'}`);
    const v = rules.find((r) => r.vendorId === vendorId && r.categoryId === null);
    if (v) return hit(v, 'VENDOR', 'Vendor rate');
    const cr = rules.find((r) => r.vendorId === null && r.categoryId === top);
    if (cr) return hit(cr, 'CATEGORY', `${cr.category?.name ?? 'Category'} rate`);
    return { ruleId: null, ratePct: def, source: 'DEFAULT', label: 'Default rate' };
  };
}

export interface RuleInput { categoryId?: string | null; vendorId?: string | null; ratePct: number; effectiveFrom?: Date; note?: string }

/** Sets a new rate from a date. The rule it replaces keeps its history and ends where the new one starts. */
export async function setRule(input: RuleInput, actor: Actor) {
  if (!(input.ratePct >= 0 && input.ratePct <= 100)) throw unprocessable('The rate must be between 0 and 100 percent.', { fields: { ratePct: 'Between 0 and 100.' } });
  if (!input.categoryId && !input.vendorId) throw unprocessable('Choose a category, a vendor, or both.');
  const from = input.effectiveFrom ?? new Date();
  return prisma.$transaction(async (tx) => {
    if (input.categoryId) {
      const cat = await tx.category.findUnique({ where: { id: input.categoryId } });
      if (!cat) throw notFound('Category');
      if (cat.parentId) throw unprocessable('Commission is set on top-level categories. Choose the main category.', { fields: { categoryId: 'Choose a main category.' } });
    }
    if (input.vendorId && !(await tx.vendor.findUnique({ where: { id: input.vendorId } }))) throw notFound('Vendor');
    const scope = { categoryId: input.categoryId ?? null, vendorId: input.vendorId ?? null };
    const later = await tx.commissionRule.findFirst({ where: { ...scope, effectiveFrom: { gt: from } } });
    if (later) throw conflict('A later rate is already planned for this. Choose a date after it, or change that rate.');
    // Closes whatever was running when the new rate starts.
    await tx.commissionRule.updateMany({ where: { ...scope, effectiveFrom: { lte: from }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: from } }] }, data: { effectiveTo: from } });
    return tx.commissionRule.create({ data: { ...scope, ratePct: input.ratePct, effectiveFrom: from, note: input.note ?? null, createdById: actor.id } });
  });
}

export async function listRules(q: { vendorId?: string; categoryId?: string; history?: boolean } = {}) {
  const now = new Date();
  const rows = await prisma.commissionRule.findMany({
    where: { ...(q.vendorId ? { vendorId: q.vendorId } : {}), ...(q.categoryId ? { categoryId: q.categoryId } : {}), ...(q.history ? {} : active(now)) },
    include: { category: { select: { name: true, slug: true } }, vendor: { select: { businessName: true } } },
    orderBy: [{ effectiveFrom: 'desc' }],
  });
  return rows.map((r) => ({
    id: r.id, categoryId: r.categoryId, category: r.category?.name ?? null, vendorId: r.vendorId, vendor: r.vendor?.businessName ?? null, ratePct: Number(r.ratePct),
    effectiveFrom: r.effectiveFrom.toISOString(), effectiveFromText: formatSaDateTime(r.effectiveFrom), effectiveTo: r.effectiveTo?.toISOString() ?? null, effectiveToText: r.effectiveTo ? formatSaDateTime(r.effectiveTo) : null,
    current: r.effectiveFrom <= now && (!r.effectiveTo || r.effectiveTo > now), note: r.note,
  }));
}

/** Share of a Decimal amount for part of a quantity, with the rounding fixed: the cumulative amount is rounded, so parts add up exactly. */
export function shareOf(totalCents: number, quantity: number, unitsBefore: number, units: number) {
  if (quantity <= 0) return 0;
  const upTo = (n: number) => Math.round((totalCents * n) / quantity);
  return upTo(Math.min(quantity, unitsBefore + units)) - upTo(Math.min(quantity, unitsBefore));
}

/**
 * Commission for the delivered items of a parcel. Each entry keeps the rule, the rate, the amount the
 * rate was applied to and the result. VAT shows only when Martify is VAT registered (the commission
 * then includes VAT) and, for the sale, when the vendor is VAT registered.
 */
export async function createCommissionEntries(vendorOrderId: string) {
  const sub = await prisma.vendorOrder.findUnique({ where: { id: vendorOrderId }, include: { items: true, order: { select: { createdAt: true } } } });
  if (!sub) return 0;
  const s = await getSettings(['tax.martify_vat_registered', 'tax.vat_rate']);
  const martifyVat = Boolean(s['tax.martify_vat_registered']);
  const vatRate = Number(s['tax.vat_rate'] ?? 15);
  let made = 0;
  for (const it of sub.items) {
    const units = it.quantity - it.cancelledQty;
    if (units <= 0) continue;
    if (await prisma.commissionEntry.findFirst({ where: { orderItemId: it.id, kind: 'SALE' } })) continue;
    const base = shareOf(toCents(it.lineTotal) + toCents(it.discountMartify), it.quantity, 0, units);
    const commission = shareOf(toCents(it.commissionAmount), it.quantity, 0, units);
    const { ruleId, label } = await ruleLabelForItem(it, sub.order.createdAt);
    await prisma.commissionEntry.create({
      data: {
        kind: 'SALE', orderId: sub.orderId, vendorOrderId: sub.id, vendorId: sub.vendorId, orderItemId: it.id, ruleId, ruleLabel: label, quantity: units,
        ratePct: it.commissionRate, baseAmount: fromCents(base), commissionAmount: fromCents(commission), commissionVat: fromCents(martifyVat ? vatIncluded(commission, vatRate) : 0),
        salesVat: fromCents(sub.vatRegistered ? shareOf(toCents(it.vatAmount), it.quantity, 0, units) : 0),
      },
    }).then(() => { made += 1; }).catch(() => undefined);
  }
  return made;
}

export const entryView = (e: { id: string; kind: string; ruleLabel: string; quantity: number; ratePct: unknown; baseAmount: unknown; commissionAmount: unknown; commissionVat: unknown; salesVat: unknown; createdAt: Date; orderItem?: { name: string }; vendorOrder?: { subOrderNumber: string } }) => ({
  id: e.id, kind: e.kind, kindText: e.kind === 'SALE' ? 'Commission on a delivered item' : 'Commission taken back on a refund', rule: e.ruleLabel, quantity: e.quantity, ratePct: Number(e.ratePct), baseAmount: Number(e.baseAmount), commission: Number(e.commissionAmount),
  commissionVat: Number(e.commissionVat), commissionExVat: Math.round((Number(e.commissionAmount) - Number(e.commissionVat)) * 100) / 100, salesVat: Number(e.salesVat), at: e.createdAt.toISOString(), atText: formatSaDateTime(e.createdAt),
  item: e.orderItem?.name ?? null, parcel: e.vendorOrder?.subOrderNumber ?? null,
});
