import { describe, expect, it } from 'vitest';
import { allocate, bandFeeCents, computeTotals, couponDiscountCents, couponSpendProblem, vatIncluded, weightBandsError, type CouponInput, type PriceLineInput, type PricingRules } from '../src/modules/commerce/pricing';
import { canTransition, deriveMasterStatus, STATUS_ORDER, TRANSITIONS } from '../src/modules/commerce/status';
import { pfSignature } from '../src/modules/commerce/payfast';
import { invoiceNumber } from '../src/modules/commerce/invoices';

/** Pure money and status rules (no database). Amounts are in cents. */

const BANDS = [
  { maxKg: 2, home: 99, retailPoint: 59 },
  { maxKg: 5, home: 129, retailPoint: 79 },
  { maxKg: 20, home: 199, retailPoint: 129 },
  { maxKg: null, home: 349, retailPoint: null },
];
const rules = (over: Partial<PricingRules> = {}): PricingRules => ({
  vatRatePct: 15, freeThresholdCents: 100_000, weightBands: BANDS, feeMode: 'per_order', martifyVatRegistered: false, retailPointMaxKg: 20, ...over,
});
const line = (over: Partial<PriceLineInput> = {}): PriceLineInput => ({
  key: over.key ?? 'a', vendorId: 'v1', vatRegistered: true, commissionRatePct: 10, unitListCents: 11_500, unitPriceCents: 11_500, quantity: 1, unitWeightKg: 1, promoFundedBy: null, ...over,
});
const coupon = (over: Partial<CouponInput> = {}): CouponInput => ({
  type: 'PERCENTAGE', value: 10, maxDiscountCents: null, minSpendCents: null, fundedBy: 'MARTIFY', vendorSharePct: null, vendorId: null, ...over,
});

describe('totals and VAT', () => {
  it('VAT is the part included in the price, at rate/(100+rate)', () => {
    expect(vatIncluded(11_500, 15)).toBe(1_500);
    expect(vatIncluded(10_000, 15)).toBe(1_304);
    expect(vatIncluded(10_000, 0)).toBe(0);
  });

  it('shows VAT only for VAT-registered vendors, and the total is goods + delivery', () => {
    const t = computeTotals([line({ key: 'a', vendorId: 'v1', vatRegistered: true }), line({ key: 'b', vendorId: 'v2', vatRegistered: false })], 'HOME_DELIVERY', rules());
    expect(t.lines[0].vatCents).toBe(1_500);
    expect(t.lines[1].vatCents).toBe(0);
    expect(t.vatCents).toBe(1_500);
    expect(t.subtotalCents).toBe(23_000);
    expect(t.deliveryFeeCents).toBe(9_900); // 2 kg in the first band
    expect(t.totalCents).toBe(23_000 + 9_900);
    expect(t.vendors.map((v) => v.totalCents).reduce((a, b) => a + b, 0)).toBe(t.totalCents);
  });

  it('splits the money per vendor: commission, vendor amount and who funded the discount', () => {
    const t = computeTotals(
      [line({ key: 'a', vendorId: 'v1', unitListCents: 20_000, unitPriceCents: 15_000, promoFundedBy: 'VENDOR', commissionRatePct: 10 })],
      'HOME_DELIVERY', rules(), coupon({ type: 'FIXED', value: 10, fundedBy: 'MARTIFY' }),
    );
    const l = t.lines[0];
    expect(l.promoDiscountCents).toBe(5_000);
    expect(l.couponDiscountCents).toBe(1_000);
    expect(l.discountVendorCents).toBe(5_000);
    expect(l.discountMartifyCents).toBe(1_000);
    // Commission is on what the customer paid plus what Martify funded (the vendor still sold at 150).
    expect(l.commissionCents).toBe(1_500);
    expect(l.vendorAmountCents).toBe(13_500);
  });

  it('gives free delivery once goods after discounts reach the threshold (0 = never free)', () => {
    expect(computeTotals([line({ unitPriceCents: 100_000, unitListCents: 100_000 })], 'HOME_DELIVERY', rules()).deliveryFeeCents).toBe(0);
    expect(computeTotals([line({ unitPriceCents: 99_999, unitListCents: 99_999 })], 'HOME_DELIVERY', rules()).deliveryFeeCents).toBe(9_900);
    const coupled = computeTotals([line({ unitPriceCents: 100_000, unitListCents: 100_000 })], 'HOME_DELIVERY', rules(), coupon({ type: 'FIXED', value: 1 }));
    expect(coupled.freeDelivery).toBe(false);
    expect(computeTotals([line({ unitPriceCents: 900_000, unitListCents: 900_000 })], 'HOME_DELIVERY', rules({ freeThresholdCents: 0 })).deliveryFeeCents).toBe(9_900);
  });

  it('charges the lower Retail Point fee and refuses Retail Point for heavy parcels', () => {
    const t = computeTotals([line({ unitWeightKg: 3 })], 'RETAIL_POINT', rules());
    expect(t.deliveryFeeCents).toBe(7_900);
    expect(t.homeDeliveryFeeCents).toBe(12_900);
    expect(t.retailPointFeeCents).toBe(7_900);
    const heavy = computeTotals([line({ unitWeightKg: 25 })], 'RETAIL_POINT', rules());
    expect(heavy.methodProblem).toMatch(/Retail Points accept parcels up to 20 kg/);
    expect(heavy.retailPointFeeCents).toBeNull();
  });

  it('per_order mode charges one fee on the total weight, shared by weight; per_vendor charges each parcel', () => {
    const lines = [line({ key: 'a', vendorId: 'v1', unitWeightKg: 1 }), line({ key: 'b', vendorId: 'v2', unitWeightKg: 3 })];
    const one = computeTotals(lines, 'HOME_DELIVERY', rules());
    expect(one.deliveryFeeCents).toBe(12_900); // 4 kg band
    expect(one.vendors.map((v) => v.deliveryFeeCents)).toEqual([3_225, 9_675]);
    const each = computeTotals(lines, 'HOME_DELIVERY', rules({ feeMode: 'per_vendor' }));
    expect(each.deliveryFeeCents).toBe(9_900 + 12_900);
  });

  it('allocates amounts without losing a cent', () => {
    const parts = allocate(1_000, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1_000);
    expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
  });
});

describe('weight-band fees', () => {
  it('picks the first band the weight fits (upper limit inclusive)', () => {
    expect(bandFeeCents(BANDS, 2, 'HOME_DELIVERY')).toBe(9_900);
    expect(bandFeeCents(BANDS, 2.001, 'HOME_DELIVERY')).toBe(12_900);
    expect(bandFeeCents(BANDS, 50, 'HOME_DELIVERY')).toBe(34_900);
    expect(bandFeeCents(BANDS, 50, 'RETAIL_POINT')).toBeNull();
  });

  it('rejects broken band tables before they are saved', () => {
    expect(weightBandsError(BANDS)).toBeNull();
    expect(weightBandsError([])).not.toBeNull();
    expect(weightBandsError([{ maxKg: 5, home: 99, retailPoint: 59 }, { maxKg: 2, home: 129, retailPoint: 79 }])).not.toBeNull();
    expect(weightBandsError([{ maxKg: 5, home: -1, retailPoint: 59 }])).not.toBeNull();
  });
});

describe('coupon rules', () => {
  it('percentage with a cap, fixed amount, never more than the spend', () => {
    expect(couponDiscountCents(coupon({ value: 10 }), 50_000)).toBe(5_000);
    expect(couponDiscountCents(coupon({ value: 10, maxDiscountCents: 2_000 }), 50_000)).toBe(2_000);
    expect(couponDiscountCents(coupon({ type: 'FIXED', value: 50 }), 20_000)).toBe(5_000);
    expect(couponDiscountCents(coupon({ type: 'FIXED', value: 500 }), 20_000)).toBe(20_000);
  });

  it('enforces the minimum spend', () => {
    const c = coupon({ minSpendCents: 30_000 });
    expect(couponSpendProblem(c, 29_999)).toMatch(/Spend at least R300.00/);
    expect(couponSpendProblem({ ...c, vendorId: 'v1' }, 19_999, 'Karoo Craft Co.')).toBe('Spend at least R300.00 on Karoo Craft Co. items to use this coupon.');
    expect(couponSpendProblem(c, 30_000)).toBeNull();
    expect(couponDiscountCents(c, 29_999)).toBe(0);
  });

  it("a vendor's coupon only discounts that vendor's items, and a shared one splits the cost", () => {
    const t = computeTotals(
      [line({ key: 'a', vendorId: 'v1', unitPriceCents: 10_000, unitListCents: 10_000 }), line({ key: 'b', vendorId: 'v2', unitPriceCents: 10_000, unitListCents: 10_000 })],
      'HOME_DELIVERY', rules(), coupon({ value: 20, vendorId: 'v2', fundedBy: 'SHARED', vendorSharePct: 25 }),
    );
    expect(t.lines[0].couponDiscountCents).toBe(0);
    expect(t.lines[1].couponDiscountCents).toBe(2_000);
    expect(t.lines[1].discountVendorCents).toBe(500);
    expect(t.lines[1].discountMartifyCents).toBe(1_500);
  });
});

describe('order status transitions', () => {
  it('has the 22 specification statuses plus the five extra ones', () => {
    expect(STATUS_ORDER).toHaveLength(27);
    for (const s of ['PAYMENT_FAILED', 'DELIVERY_FAILED', 'RETURNED_TO_SENDER', 'PARTIALLY_RETURNED', 'PARTIALLY_REFUNDED']) expect(STATUS_ORDER).toContain(s);
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...STATUS_ORDER].sort());
  });

  it('allows only valid moves', () => {
    expect(canTransition('PENDING_PAYMENT', 'PAYMENT_CONFIRMED')).toBe(true);
    expect(canTransition('PENDING_PAYMENT', 'DELIVERED')).toBe(false);
    expect(canTransition('PROCESSING', 'READY_FOR_COURIER_COLLECTION')).toBe(true);
    expect(canTransition('OUT_FOR_DELIVERY', 'DELIVERY_FAILED')).toBe(true);
    expect(canTransition('DELIVERED', 'PROCESSING')).toBe(false);
    expect(canTransition('CANCELLED', 'PAYMENT_CONFIRMED')).toBe(false);
    expect(TRANSITIONS.REFUNDED).toEqual([]);
  });

  it('derives the master order status from its sub-orders', () => {
    expect(deriveMasterStatus(['PROCESSING', 'PROCESSING'])).toBe('PROCESSING');
    expect(deriveMasterStatus(['CANCELLED', 'CANCELLED'])).toBe('CANCELLED');
    expect(deriveMasterStatus(['CANCELLED', 'DELIVERED'])).toBe('DELIVERED');
    expect(deriveMasterStatus(['DELIVERED', 'COLLECTED_BY_CUSTOMER'])).toBe('DELIVERED');
    expect(deriveMasterStatus(['PAYMENT_CONFIRMED', 'OUT_FOR_DELIVERY'])).toBe('PAYMENT_CONFIRMED');
    expect(deriveMasterStatus(['REFUNDED', 'DELIVERED'])).toBe('PARTIALLY_REFUNDED');
    expect(deriveMasterStatus(['REFUNDED', 'CANCELLED'])).toBe('PARTIALLY_REFUNDED');
    expect(deriveMasterStatus(['RETURN_REQUESTED', 'DELIVERED'])).toBe('RETURN_REQUESTED');
  });
});

describe('PayFast signature and invoice numbers', () => {
  it('signs like PayFast: url-encoded with + for spaces, passphrase last, empty values skipped', () => {
    const fields: [string, string][] = [['merchant_id', '10000100'], ['merchant_key', '46f0cd694581a'], ['amount', '100.00'], ['item_name', 'Test item'], ['custom_str1', '']];
    const sig = pfSignature(fields, 'jt7NOE43FZPn');
    // Same fields without the empty one give the same signature; a different passphrase does not.
    expect(sig).toBe(pfSignature(fields.slice(0, 4), 'jt7NOE43FZPn'));
    expect(sig).not.toBe(pfSignature(fields, 'other'));
    expect(sig).toMatch(/^[0-9a-f]{32}$/);
  });

  it('formats invoice numbers with a fixed width', () => {
    expect(invoiceNumber(1)).toBe('INV-000001');
    expect(invoiceNumber(123456)).toBe('INV-123456');
  });
});
