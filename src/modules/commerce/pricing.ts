import { formatRand } from '../../lib/money';
/**
 * Checkout money rules as pure functions (no database), so every rule is unit-tested.
 * All amounts are integer cents; rands are converted at the edges (toCents / fromCents).
 * Every number used here comes from the settings table (see loadPricingRules in checkout.ts).
 *
 * Assumptions (documented in docs/api-module-2.md):
 *  - Prices are VAT-inclusive. VAT is only shown for VAT-registered vendors on VAT-applicable products,
 *    and is the VAT contained in what the customer pays for the line: amount × rate / (100 + rate).
 *  - Delivery fees carry VAT only when Martify itself is VAT registered (setting tax.martify_vat_registered).
 *  - Free delivery applies when the goods value after discounts reaches delivery.free_threshold (0 = never free).
 *  - Commission is charged on the vendor's sales value: what the customer paid for the line plus any
 *    discount Martify funded (so a Martify-funded discount never reduces the vendor's earnings).
 */

export type Method = 'HOME_DELIVERY' | 'RETAIL_POINT';
export type Funding = 'MARTIFY' | 'VENDOR' | 'SHARED';

export interface WeightBand {
  /** Upper weight limit in kg (inclusive); null = no upper limit. */
  maxKg: number | null;
  /** Home delivery fee in rand. */
  home: number | null;
  /** Retail Point collection fee in rand (null = not offered for this weight). */
  retailPoint: number | null;
}

export interface PricingRules {
  vatRatePct: number;
  freeThresholdCents: number;
  weightBands: WeightBand[];
  feeMode: 'per_order' | 'per_vendor';
  martifyVatRegistered: boolean;
  retailPointMaxKg: number;
}

export interface PriceLineInput {
  key: string;
  vendorId: string;
  /** Lines with the same group become one sub-order (vendor + fulfilment method). Defaults to vendorId. */
  groupKey?: string;
  /** True only when the vendor is VAT registered and the product is VAT-applicable. */
  vatRegistered: boolean;
  commissionRatePct: number;
  /** Normal price per unit (cents). */
  unitListCents: number;
  /** Price per unit before coupons (promotion price when one applies). */
  unitPriceCents: number;
  quantity: number;
  /** Weight of one unit in kg. */
  unitWeightKg: number;
  promoFundedBy: Funding | null;
}

export interface CouponInput {
  type: 'PERCENTAGE' | 'FIXED';
  /** Percent (0–100) or rand amount. */
  value: number;
  maxDiscountCents: number | null;
  minSpendCents: number | null;
  fundedBy: Funding;
  /** Vendor's share (%) of a SHARED coupon. */
  vendorSharePct: number | null;
  /** A vendor's own coupon only discounts that vendor's lines. */
  vendorId: string | null;
}

export const toCents = (rand: unknown): number => Math.round(Number(rand ?? 0) * 100);
export const fromCents = (cents: number): number => Math.round(cents) / 100;

/** VAT contained in a VAT-inclusive amount. */
export const vatIncluded = (grossCents: number, ratePct: number): number => (ratePct > 0 ? Math.round((grossCents * ratePct) / (100 + ratePct)) : 0);

/**
 * Splits `total` cents across `weights` in proportion, so the parts always add up to the total
 * (largest-remainder method; ties go to the earlier item).
 */
export function allocate(totalCents: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (totalCents === 0 || sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (totalCents * w) / sum);
  const parts = raw.map((r) => Math.floor(r));
  let left = totalCents - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; left > 0 && k < order.length; k += 1, left -= 1) parts[order[k].i] += 1;
  return parts;
}

/** Returns an error message if the weight-band table is not usable, else null. */
export function weightBandsError(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return 'Add at least one weight band.';
  let prev = 0;
  for (const [i, b] of value.entries()) {
    if (!b || typeof b !== 'object') return `Band ${i + 1} is not valid.`;
    const { maxKg, home, retailPoint } = b as Record<string, unknown>;
    const last = i === value.length - 1;
    if (maxKg !== null && (typeof maxKg !== 'number' || maxKg <= prev)) return `Band ${i + 1}: the weight limit must be higher than the band before it.`;
    if (maxKg === null && !last) return 'Only the last band can have no weight limit.';
    for (const [label, fee] of [['home delivery', home], ['Retail Point', retailPoint]] as const) {
      if (fee !== null && (typeof fee !== 'number' || fee < 0)) return `Band ${i + 1}: the ${label} fee must be 0 or more (or empty if not offered).`;
    }
    if (typeof maxKg === 'number') prev = maxKg;
  }
  return null;
}

/** Fee in cents for a parcel weight and method, or null when the method is not offered for that weight. */
export function bandFeeCents(bands: WeightBand[], weightKg: number, method: Method): number | null {
  const band = bands.find((b) => b.maxKg == null || weightKg <= b.maxKg + 1e-9);
  if (!band) return null;
  const fee = method === 'HOME_DELIVERY' ? band.home : band.retailPoint;
  return fee == null ? null : toCents(fee);
}

/** Why a coupon cannot be used for this spend, or null if it can (dates and use limits are checked by the caller). */
export function couponSpendProblem(coupon: CouponInput, eligibleSubtotalCents: number, vendorName?: string | null): string | null {
  if (eligibleSubtotalCents <= 0) return coupon.vendorId ? `This coupon only applies to items from ${vendorName ?? 'its vendor'}, and none are in your cart.` : 'Add items to your cart to use this coupon.';
  if (coupon.minSpendCents != null && eligibleSubtotalCents < coupon.minSpendCents) {
    const amount = formatRand(fromCents(coupon.minSpendCents));
    return coupon.vendorId ? `Spend at least ${amount} on ${vendorName ?? 'its vendor'} items to use this coupon.` : `Spend at least ${amount} on your order to use this coupon.`;
  }
  return null;
}

/** Coupon discount in cents for an eligible subtotal (never more than the subtotal). */
export function couponDiscountCents(coupon: CouponInput, eligibleSubtotalCents: number): number {
  if (couponSpendProblem(coupon, eligibleSubtotalCents)) return 0;
  let d = coupon.type === 'PERCENTAGE' ? Math.round((eligibleSubtotalCents * coupon.value) / 100) : toCents(coupon.value);
  if (coupon.type === 'PERCENTAGE' && coupon.maxDiscountCents != null) d = Math.min(d, coupon.maxDiscountCents);
  return Math.max(0, Math.min(d, eligibleSubtotalCents));
}

const share = (amount: number, funding: Funding | null, vendorSharePct: number | null) => {
  if (!funding || amount === 0) return { martify: 0, vendor: 0 };
  if (funding === 'MARTIFY') return { martify: amount, vendor: 0 };
  if (funding === 'VENDOR') return { martify: 0, vendor: amount };
  const vendor = Math.round((amount * (vendorSharePct ?? 50)) / 100);
  return { martify: amount - vendor, vendor };
};

export interface PricedLine extends PriceLineInput {
  lineSubtotalCents: number;
  promoDiscountCents: number;
  couponDiscountCents: number;
  discountMartifyCents: number;
  discountVendorCents: number;
  vatCents: number;
  lineTotalCents: number;
  commissionCents: number;
  vendorAmountCents: number;
  weightKg: number;
}

export interface PricedVendor {
  groupKey: string;
  vendorId: string;
  subtotalCents: number;
  discountCents: number;
  discountMartifyCents: number;
  discountVendorCents: number;
  deliveryFeeCents: number;
  vatCents: number;
  commissionCents: number;
  vendorAmountCents: number;
  totalCents: number;
  weightKg: number;
  retailPointAllowed: boolean;
}

export interface Totals {
  lines: PricedLine[];
  vendors: PricedVendor[];
  subtotalCents: number;
  promoSavingsCents: number;
  discountCents: number;
  deliveryFeeCents: number;
  deliveryVatCents: number;
  vatCents: number;
  totalCents: number;
  totalWeightKg: number;
  freeDelivery: boolean;
  /** Null when the method can be used; otherwise the reason it cannot. */
  methodProblem: string | null;
  homeDeliveryFeeCents: number | null;
  retailPointFeeCents: number | null;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Delivery fee per vendor parcel for a method, or a problem message. */
function deliveryFees(vendors: { vendorId: string; weightKg: number }[], method: Method, rules: PricingRules, goodsCents: number) {
  const free = rules.freeThresholdCents > 0 && goodsCents >= rules.freeThresholdCents;
  if (method === 'RETAIL_POINT') {
    const heavy = vendors.find((v) => v.weightKg > rules.retailPointMaxKg + 1e-9);
    if (heavy) return { problem: `A parcel weighs ${round3(heavy.weightKg)} kg. Retail Points accept parcels up to ${rules.retailPointMaxKg} kg, so choose home delivery.`, fees: null, free };
  }
  if (rules.feeMode === 'per_vendor') {
    const fees = vendors.map((v) => bandFeeCents(rules.weightBands, v.weightKg, method));
    if (fees.some((f) => f == null)) return { problem: method === 'RETAIL_POINT' ? 'Retail Point collection is not offered for this weight.' : 'Home delivery is not offered for this weight.', fees: null, free };
    return { problem: null, fees: free ? fees.map(() => 0) : (fees as number[]), free };
  }
  const totalKg = vendors.reduce((s, v) => s + v.weightKg, 0);
  const fee = bandFeeCents(rules.weightBands, totalKg, method);
  if (fee == null) return { problem: method === 'RETAIL_POINT' ? 'Retail Point collection is not offered for this weight.' : 'Home delivery is not offered for this weight.', fees: null, free };
  const charged = free ? 0 : fee;
  // Share one fee between the parcels by weight (by count if everything weighs nothing).
  const weights = vendors.map((v) => (totalKg > 0 ? v.weightKg : 1));
  return { problem: null, fees: allocate(charged, weights), free };
}

/**
 * Prices a cart: line amounts, coupon allocation, VAT, delivery fee per vendor parcel,
 * commission and the vendor's amount, plus sub-order and order totals.
 */
export function computeTotals(input: PriceLineInput[], method: Method, rules: PricingRules, coupon: CouponInput | null = null): Totals {
  const lines: PricedLine[] = input.map((l) => {
    const lineSubtotalCents = l.unitPriceCents * l.quantity;
    const promoDiscountCents = Math.max(0, (l.unitListCents - l.unitPriceCents) * l.quantity);
    return {
      ...l, lineSubtotalCents, promoDiscountCents, couponDiscountCents: 0, discountMartifyCents: 0, discountVendorCents: 0,
      vatCents: 0, lineTotalCents: lineSubtotalCents, commissionCents: 0, vendorAmountCents: 0, weightKg: round3(l.unitWeightKg * l.quantity),
    };
  });

  // Coupon: allocate across eligible lines by value.
  if (coupon) {
    const eligible = lines.filter((l) => !coupon.vendorId || l.vendorId === coupon.vendorId);
    const eligibleSubtotal = eligible.reduce((s, l) => s + l.lineSubtotalCents, 0);
    const discount = couponDiscountCents(coupon, eligibleSubtotal);
    const parts = allocate(discount, eligible.map((l) => l.lineSubtotalCents));
    eligible.forEach((l, i) => { l.couponDiscountCents = parts[i]; });
  }

  for (const l of lines) {
    const promo = share(l.promoDiscountCents, l.promoFundedBy, null);
    const cpn = share(l.couponDiscountCents, coupon?.fundedBy ?? null, coupon?.vendorSharePct ?? null);
    l.discountMartifyCents = promo.martify + cpn.martify;
    l.discountVendorCents = promo.vendor + cpn.vendor;
    l.lineTotalCents = l.lineSubtotalCents - l.couponDiscountCents;
    l.vatCents = l.vatRegistered ? vatIncluded(l.lineTotalCents, rules.vatRatePct) : 0;
    const salesValue = l.lineTotalCents + l.discountMartifyCents;
    l.commissionCents = Math.round((salesValue * l.commissionRatePct) / 100);
    l.vendorAmountCents = salesValue - l.commissionCents;
  }

  const groupOf = (l: PriceLineInput) => l.groupKey ?? l.vendorId;
  const groups = [...new Set(lines.map(groupOf))];
  const vendors: PricedVendor[] = groups.map((groupKey) => {
    const ls = lines.filter((l) => groupOf(l) === groupKey);
    const vendorId = ls[0].vendorId;
    const sum = (f: (l: PricedLine) => number) => ls.reduce((s, l) => s + f(l), 0);
    const weightKg = round3(sum((l) => l.weightKg));
    return {
      groupKey,
      vendorId,
      subtotalCents: sum((l) => l.lineSubtotalCents),
      discountCents: sum((l) => l.couponDiscountCents),
      discountMartifyCents: sum((l) => l.discountMartifyCents),
      discountVendorCents: sum((l) => l.discountVendorCents),
      deliveryFeeCents: 0,
      vatCents: sum((l) => l.vatCents),
      commissionCents: sum((l) => l.commissionCents),
      vendorAmountCents: sum((l) => l.vendorAmountCents),
      totalCents: sum((l) => l.lineTotalCents),
      weightKg,
      retailPointAllowed: weightKg <= rules.retailPointMaxKg + 1e-9,
    };
  });

  const subtotalCents = lines.reduce((s, l) => s + l.lineSubtotalCents, 0);
  const discountCents = lines.reduce((s, l) => s + l.couponDiscountCents, 0);
  const goodsCents = subtotalCents - discountCents;
  const parcels = vendors.map((v) => ({ vendorId: v.groupKey, weightKg: v.weightKg }));
  const quote = (m: Method) => {
    const r = deliveryFees(parcels, m, rules, goodsCents);
    return r.fees ? r.fees.reduce((a, b) => a + b, 0) : null;
  };
  const chosen = deliveryFees(parcels, method, rules, goodsCents);
  let deliveryVatCents = 0;
  if (chosen.fees) {
    vendors.forEach((v, i) => {
      v.deliveryFeeCents = chosen.fees![i];
      v.totalCents += v.deliveryFeeCents;
      if (rules.martifyVatRegistered) deliveryVatCents += vatIncluded(v.deliveryFeeCents, rules.vatRatePct);
    });
  }
  const deliveryFeeCents = vendors.reduce((s, v) => s + v.deliveryFeeCents, 0);
  const vatCents = lines.reduce((s, l) => s + l.vatCents, 0) + deliveryVatCents;

  return {
    lines,
    vendors,
    subtotalCents,
    promoSavingsCents: lines.reduce((s, l) => s + l.promoDiscountCents, 0),
    discountCents,
    deliveryFeeCents,
    deliveryVatCents,
    vatCents,
    totalCents: goodsCents + deliveryFeeCents,
    totalWeightKg: round3(parcels.reduce((s, p) => s + p.weightKg, 0)),
    freeDelivery: chosen.free,
    methodProblem: lines.length === 0 ? 'Your cart is empty.' : chosen.problem,
    homeDeliveryFeeCents: lines.length ? quote('HOME_DELIVERY') : null,
    retailPointFeeCents: lines.length ? quote('RETAIL_POINT') : null,
  };
}
