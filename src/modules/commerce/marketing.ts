import { z } from 'zod';
import type { Coupon, Prisma, Promotion, PromotionItem } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { num } from '../../lib/http';
import { unprocessable } from '../../lib/errors';
import { saDateTime } from '../../lib/datetime';
import { getSettings } from '../../services/settings';
import { PROMOTION_TYPE_LABEL, PROMOTION_TYPE_SLUG, normaliseCode } from './promotions-service';
import { productWhere, type Tx } from './common';

/** Coupons and promotions: validation against the limits in settings, and response shapes. */

const dateTime = saDateTime;

export const couponSchema = z
  .object({
    code: z.string().trim().min(3, 'At least 3 characters.').max(30).regex(/^[A-Za-z0-9_-]+$/, 'Letters, numbers, - and _ only.'),
    description: z.string().trim().max(200).optional(),
    type: z.enum(['PERCENTAGE', 'FIXED']),
    value: z.coerce.number().positive('Must be more than 0.'),
    maxDiscount: z.coerce.number().positive().nullish(),
    minSpend: z.coerce.number().min(0).nullish(),
    startsAt: dateTime,
    endsAt: dateTime,
    usageLimit: z.coerce.number().int().min(1).nullish(),
    perCustomerLimit: z.coerce.number().int().min(1).nullish(),
    fundedBy: z.enum(['MARTIFY', 'VENDOR', 'SHARED']).default('MARTIFY'),
    vendorSharePct: z.coerce.number().min(0).max(100).nullish(),
    /** Vendor slug or id: the coupon then only applies to that vendor's items. */
    vendor: z.string().max(120).nullish(),
    active: z.boolean().default(true),
  })
  .refine((c) => c.endsAt > c.startsAt, { message: 'The end must be after the start.', path: ['endsAt'] })
  .refine((c) => c.fundedBy === 'MARTIFY' || c.vendor, { message: 'Choose the vendor that pays for this discount.', path: ['vendor'] })
  .refine((c) => c.fundedBy !== 'SHARED' || c.vendorSharePct != null, { message: "Enter the vendor's share.", path: ['vendorSharePct'] });

export type CouponBody = z.infer<typeof couponSchema>;

/** Checks a coupon against the limits in settings and returns the data to save. */
export async function couponData(b: CouponBody): Promise<Prisma.CouponUncheckedCreateInput> {
  const s = await getSettings(['promotions.coupon_max_percent', 'promotions.coupon_max_fixed', 'promotions.coupon_max_per_customer']);
  const maxPct = Number(s['promotions.coupon_max_percent'] ?? 100);
  const maxFixed = Number(s['promotions.coupon_max_fixed'] ?? Infinity);
  const maxPer = Number(s['promotions.coupon_max_per_customer'] ?? Infinity);
  const fields: Record<string, string> = {};
  if (b.type === 'PERCENTAGE' && b.value > maxPct) fields.value = `A percentage coupon can give at most ${maxPct}% (Settings).`;
  if (b.type === 'FIXED' && b.value > maxFixed) fields.value = `A fixed coupon can give at most R${maxFixed} (Settings).`;
  if (b.perCustomerLimit != null && b.perCustomerLimit > maxPer) fields.perCustomerLimit = `At most ${maxPer} uses per customer (Settings).`;
  let vendorId: string | null = null;
  if (b.vendor) {
    const v = await prisma.vendor.findFirst({ where: /^[0-9a-f-]{36}$/i.test(b.vendor) ? { id: b.vendor } : { slug: b.vendor } });
    if (!v) fields.vendor = 'Vendor not found.';
    vendorId = v?.id ?? null;
  }
  if (Object.keys(fields).length) throw unprocessable('Please check the highlighted fields.', { fields });
  return {
    code: normaliseCode(b.code),
    description: b.description ?? null,
    type: b.type,
    value: b.value,
    maxDiscount: b.type === 'PERCENTAGE' ? (b.maxDiscount ?? null) : null,
    minSpend: b.minSpend ?? null,
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    usageLimit: b.usageLimit ?? null,
    perCustomerLimit: b.perCustomerLimit ?? null,
    fundedBy: b.fundedBy,
    vendorSharePct: b.fundedBy === 'SHARED' ? (b.vendorSharePct ?? 50) : null,
    vendorId,
    active: b.active,
  };
}

export function couponView(c: Coupon & { vendor?: { slug: string; businessName: string } | null }) {
  const now = new Date();
  return {
    id: c.id, code: c.code, description: c.description, type: c.type, value: num(c.value), maxDiscount: num(c.maxDiscount), minSpend: num(c.minSpend),
    startsAt: c.startsAt.toISOString(), endsAt: c.endsAt.toISOString(), usageLimit: c.usageLimit, perCustomerLimit: c.perCustomerLimit, usedCount: c.usedCount,
    fundedBy: c.fundedBy, vendorSharePct: num(c.vendorSharePct), vendor: c.vendor ? { id: c.vendor.slug, name: c.vendor.businessName } : null, active: c.active,
    state: !c.active ? 'inactive' : c.startsAt > now ? 'scheduled' : c.endsAt < now ? 'expired' : c.usageLimit != null && c.usedCount >= c.usageLimit ? 'used_up' : 'live',
  };
}

export const promotionSchema = z
  .object({
    type: z.enum(['TODAYS_DEAL', 'ONE_DAY_ONLY', 'SPECIAL_OFFER']),
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().max(500).optional(),
    startsAt: dateTime,
    endsAt: dateTime,
    active: z.boolean().default(true),
    fundedBy: z.enum(['MARTIFY', 'VENDOR', 'SHARED']).optional(),
    items: z.array(z.object({ productId: z.string().min(1).max(120), promoPrice: z.coerce.number().positive('Must be more than 0.'), stockLimit: z.coerce.number().int().min(1).nullish() })).min(1, 'Add at least one product.').max(100),
  })
  .refine((p) => p.endsAt > p.startsAt, { message: 'The end must be after the start.', path: ['endsAt'] })
  .refine((p) => p.type !== 'ONE_DAY_ONLY' || p.endsAt.getTime() - p.startsAt.getTime() <= 86_400_000, { message: 'A One Day Only promotion lasts 24 hours at most.', path: ['endsAt'] });

export type PromotionBody = z.infer<typeof promotionSchema>;

/**
 * Creates or replaces a promotion. Vendors may only include their own published products and
 * always fund their own promotions. The promotional price must be below the normal price and
 * within promotions.max_promo_discount_percent.
 */
export async function savePromotion(b: PromotionBody, opts: { vendorId?: string; createdById: string; id?: string }) {
  const s = await getSettings(['promotions.max_promo_discount_percent']);
  const maxPct = Number(s['promotions.max_promo_discount_percent'] ?? 100);
  const products = await prisma.product.findMany({ where: { OR: b.items.map((i) => productWhere(i.productId)) } });
  const fields: Record<string, string> = {};
  const items = b.items.map((it, idx) => {
    const p = products.find((x) => x.id === it.productId || x.slug === it.productId);
    if (!p) { fields[`items.${idx}.productId`] = 'Product not found.'; return null; }
    if (opts.vendorId && p.vendorId !== opts.vendorId) { fields[`items.${idx}.productId`] = 'You can only promote your own products.'; return null; }
    if (p.status !== 'PUBLISHED') fields[`items.${idx}.productId`] = 'Only live products can be promoted.';
    const normal = Number(p.effectivePrice);
    if (it.promoPrice >= normal) fields[`items.${idx}.promoPrice`] = `Must be below the current price (R${normal.toFixed(2)}).`;
    else if (((normal - it.promoPrice) / normal) * 100 > maxPct + 1e-9) fields[`items.${idx}.promoPrice`] = `At most ${maxPct}% off (Settings).`;
    return { productId: p.id, promoPrice: it.promoPrice, stockLimit: it.stockLimit ?? null };
  });
  if (Object.keys(fields).length) throw unprocessable('Please check the highlighted fields.', { fields });
  const data = {
    type: b.type, title: b.title, description: b.description ?? null, startsAt: b.startsAt, endsAt: b.endsAt, active: b.active,
    vendorId: opts.vendorId ?? null, fundedBy: opts.vendorId ? ('VENDOR' as const) : (b.fundedBy ?? 'MARTIFY'),
  };
  return prisma.$transaction(async (tx) => {
    if (opts.id) {
      await tx.promotion.update({ where: { id: opts.id }, data });
      // Keep sold counts for products that stay in the promotion.
      const existing = await tx.promotionItem.findMany({ where: { promotionId: opts.id } });
      const keep = new Set(items.map((i) => i!.productId));
      await tx.promotionItem.deleteMany({ where: { promotionId: opts.id, productId: { notIn: [...keep] }, orderItems: { none: {} } } });
      for (const it of items) {
        const prev = existing.find((e) => e.productId === it!.productId);
        if (prev) await tx.promotionItem.update({ where: { id: prev.id }, data: { promoPrice: it!.promoPrice, stockLimit: it!.stockLimit } });
        else await tx.promotionItem.create({ data: { promotionId: opts.id, ...it! } });
      }
      return tx.promotion.findUniqueOrThrow({ where: { id: opts.id }, include: promotionInclude });
    }
    return tx.promotion.create({ data: { ...data, createdById: opts.createdById, items: { create: items.map((i) => i!) } }, include: promotionInclude });
  });
}

export const promotionInclude = {
  vendor: { select: { slug: true, businessName: true } },
  items: { include: { product: { select: { slug: true, name: true, effectivePrice: true } } } },
} satisfies Prisma.PromotionInclude;

export function promotionView(p: Promotion & { vendor: { slug: string; businessName: string } | null; items: (PromotionItem & { product: { slug: string; name: string; effectivePrice: Prisma.Decimal } })[] }) {
  const now = new Date();
  return {
    id: p.id, type: p.type, slug: PROMOTION_TYPE_SLUG[p.type], typeLabel: PROMOTION_TYPE_LABEL[p.type], title: p.title, description: p.description,
    startsAt: p.startsAt.toISOString(), endsAt: p.endsAt.toISOString(), active: p.active, fundedBy: p.fundedBy,
    vendor: p.vendor ? { id: p.vendor.slug, name: p.vendor.businessName } : null,
    state: !p.active ? 'inactive' : p.startsAt > now ? 'scheduled' : p.endsAt < now ? 'ended' : 'live',
    items: p.items.map((i) => ({ productId: i.product.slug, name: i.product.name, normalPrice: num(i.product.effectivePrice), promoPrice: num(i.promoPrice), stockLimit: i.stockLimit, sold: i.soldCount })),
  };
}

/** Recalculates the stored rating and review count of products from their published reviews (the only source of truth). */
export async function recalcProductRatings(db: Tx | typeof prisma = prisma, productIds?: string[]) {
  const scope = productIds ? { in: productIds } : undefined;
  const groups = await db.productReview.groupBy({ by: ['productId'], where: { status: 'PUBLISHED', ...(scope ? { productId: scope } : {}) }, _avg: { rating: true }, _count: true });
  for (const g of groups) {
    await db.product.update({ where: { id: g.productId }, data: { ratingAvg: Math.round((g._avg.rating ?? 0) * 100) / 100, reviewCount: g._count } });
  }
  const withReviews = groups.map((g) => g.productId);
  await db.product.updateMany({
    where: { ...(scope ? { id: scope } : {}), AND: [{ id: { notIn: withReviews } }, { OR: [{ reviewCount: { gt: 0 } }, { ratingAvg: { gt: 0 } }] }] },
    data: { ratingAvg: 0, reviewCount: 0 },
  });
}
