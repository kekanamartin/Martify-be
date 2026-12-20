import type { Coupon, Prisma, PromotionType } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { num } from '../../lib/http';
import { couponSpendProblem, toCents, type CouponInput } from './pricing';
import type { Tx } from './common';

/** Coupon as the pricing functions need it. */
export const couponInput = (c: Coupon): CouponInput => ({
  type: c.type,
  value: Number(c.value),
  maxDiscountCents: c.maxDiscount == null ? null : toCents(c.maxDiscount),
  minSpendCents: c.minSpend == null ? null : toCents(c.minSpend),
  fundedBy: c.fundedBy,
  vendorSharePct: c.vendorSharePct == null ? null : Number(c.vendorSharePct),
  vendorId: c.vendorId,
});

export const normaliseCode = (code: string) => code.trim().toUpperCase();

export interface CouponCheck {
  coupon: Coupon | null;
  problem: string | null;
}

/**
 * Checks a coupon for a customer: active, inside its dates, under the total and per-customer
 * limits, and the spend rule. `eligibleSubtotalFor` returns the cart value the coupon can apply to.
 */
export async function checkCoupon(
  code: string,
  customerId: string,
  eligibleSubtotalFor: (c: CouponInput) => number,
  now = new Date(),
  db: Tx | typeof prisma = prisma,
): Promise<CouponCheck> {
  const coupon = await db.coupon.findUnique({ where: { code: normaliseCode(code) } });
  if (!coupon || !coupon.active) return { coupon: null, problem: 'This coupon code is not valid.' };
  if (coupon.startsAt > now) return { coupon, problem: 'This coupon is not active yet.' };
  if (coupon.endsAt < now) return { coupon, problem: 'This coupon has expired.' };
  if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) return { coupon, problem: 'This coupon has been fully used.' };
  if (coupon.perCustomerLimit != null) {
    const mine = await db.couponRedemption.count({ where: { couponId: coupon.id, customerId, active: true } });
    if (mine >= coupon.perCustomerLimit) return { coupon, problem: 'You have already used this coupon the maximum number of times.' };
  }
  const input = couponInput(coupon);
  const vendor = coupon.vendorId ? await db.vendor.findUnique({ where: { id: coupon.vendorId }, select: { businessName: true } }) : null;
  const problem = couponSpendProblem(input, eligibleSubtotalFor(input), vendor?.businessName);
  return { coupon, problem };
}

/**
 * Takes one use of the coupon inside the checkout transaction. The usage limit is part of the
 * UPDATE, so two customers cannot both take the last use.
 */
export async function claimCouponUse(tx: Tx, couponId: string): Promise<boolean> {
  const updated = await tx.$executeRaw`UPDATE "coupons" SET "used_count" = "used_count" + 1, "updated_at" = NOW() WHERE "id" = ${couponId}::uuid AND ("usage_limit" IS NULL OR "used_count" < "usage_limit")`;
  return updated === 1;
}

/** Gives a coupon use back (unpaid order failed, expired or was cancelled). Runs at most once per order. */
export async function releaseCouponUse(tx: Tx, orderId: string) {
  const red = await tx.couponRedemption.findUnique({ where: { orderId } });
  if (!red || !red.active) return;
  const { count } = await tx.couponRedemption.updateMany({ where: { id: red.id, active: true }, data: { active: false } });
  if (count === 1) await tx.$executeRaw`UPDATE "coupons" SET "used_count" = GREATEST(0, "used_count" - 1), "updated_at" = NOW() WHERE "id" = ${red.couponId}::uuid`;
}

export interface PromoPrice {
  promotionItemId: string;
  promotionId: string;
  type: PromotionType;
  title: string;
  price: number;
  fundedBy: 'MARTIFY' | 'VENDOR' | 'SHARED';
  endsAt: Date;
  remaining: number | null;
}

const livePromotionWhere = (now: Date): Prisma.PromotionWhereInput => ({ active: true, startsAt: { lte: now }, endsAt: { gte: now } });

/** Best (lowest) live promotional price for each product, if any. */
export async function promoPrices(productIds: string[], now = new Date(), db: Tx | typeof prisma = prisma): Promise<Map<string, PromoPrice>> {
  const out = new Map<string, PromoPrice>();
  if (!productIds.length) return out;
  const items = await db.promotionItem.findMany({ where: { productId: { in: productIds }, promotion: livePromotionWhere(now) }, include: { promotion: true } });
  for (const it of items) {
    if (it.stockLimit != null && it.soldCount >= it.stockLimit) continue;
    const price = Number(it.promoPrice);
    const prev = out.get(it.productId);
    if (prev && prev.price <= price) continue;
    out.set(it.productId, {
      promotionItemId: it.id, promotionId: it.promotionId, type: it.promotion.type, title: it.promotion.title, price,
      fundedBy: it.promotion.fundedBy, endsAt: it.promotion.endsAt, remaining: it.stockLimit == null ? null : it.stockLimit - it.soldCount,
    });
  }
  return out;
}

export const PROMOTION_TYPE_SLUG: Record<PromotionType, string> = { TODAYS_DEAL: 'todays-deals', ONE_DAY_ONLY: 'one-day-only', SPECIAL_OFFER: 'special-offers' };
export const PROMOTION_TYPE_LABEL: Record<PromotionType, string> = { TODAYS_DEAL: "Today's Deals", ONE_DAY_ONLY: 'One Day Only', SPECIAL_OFFER: 'Special Offers' };
export const promotionTypeFromSlug = (slug: string) => (Object.entries(PROMOTION_TYPE_SLUG).find(([, s]) => s === slug)?.[0] as PromotionType | undefined);

export { livePromotionWhere, num };

/** Adds the live promotion (and its price) to storefront product cards, so the shown price is the checkout price. */
export async function withPromotions<T extends { uuid: string; price: number; compareAt: number | null; collections?: string[] }>(cards: T[]) {
  const promos = await promoPrices(cards.map((c) => c.uuid));
  return cards.map((c) => {
    const p = promos.get(c.uuid);
    if (!p || p.price >= c.price) return { ...c, promotion: null };
    const collections = [...new Set([...(c.collections ?? []), PROMOTION_TYPE_SLUG[p.type]])];
    return { ...c, price: p.price, compareAt: c.compareAt ?? c.price, collections, promotion: { type: p.type, slug: PROMOTION_TYPE_SLUG[p.type], title: p.title, price: p.price, endsAt: p.endsAt.toISOString(), remaining: p.remaining } };
  });
}
