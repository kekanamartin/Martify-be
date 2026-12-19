/**
 * Default commercial rules and website content ("Recommended answers used until
 * Martin confirms" in the 4-Module Build Plan). They are written to the settings
 * table by the seed and edited from Admin → Settings afterwards. Code reads the
 * table through services/settings.ts and never uses these numbers directly.
 */
export interface SettingDef {
  key: string;
  group: 'commission' | 'retail_point' | 'delivery' | 'warehouse' | 'payout' | 'returns' | 'wallet' | 'tax' | 'retention' | 'catalogue' | 'website';
  label: string;
  description?: string;
  type: 'number' | 'percent' | 'money' | 'boolean' | 'json' | 'text';
  value: unknown;
  isPublic?: boolean;
}

/** Commission (percent of the selling price) by top-level category slug. */
export const DEFAULT_CATEGORY_COMMISSION: Record<string, number> = {
  electronics: 6,
  appliances: 8,
  'tools-and-hardware': 10,
  'cleaning-equipment': 10,
  'packaging-materials': 10,
  automotive: 10,
  'home-and-kitchen': 12,
  furniture: 12,
  'office-supplies': 12,
  'garden-and-outdoor': 12,
  'personal-care': 12,
  'baby-and-kids': 12,
  'sports-and-leisure': 12,
  'fashion-and-accessories': 15,
};

export const SETTING_DEFAULTS: SettingDef[] = [
  { key: 'commission.category_rates', group: 'commission', label: 'Commission by category (%)', description: 'Percentage of the selling price, by top-level category.', type: 'json', value: DEFAULT_CATEGORY_COMMISSION, isPublic: true },
  { key: 'commission.default_rate', group: 'commission', label: 'Default commission (%)', description: 'Used for categories without their own rate.', type: 'percent', value: 12, isPublic: true },
  { key: 'commission.vendor_monthly_fee', group: 'commission', label: 'Vendor monthly fee (R)', type: 'money', value: 0, isPublic: true },

  { key: 'retail_point.collection_fee', group: 'retail_point', label: 'Retail Point earning per collection (R)', type: 'money', value: 10 },
  { key: 'retail_point.return_fee', group: 'retail_point', label: 'Retail Point earning per return (R)', type: 'money', value: 10 },
  { key: 'retail_point.max_parcel_kg', group: 'retail_point', label: 'Maximum Retail Point parcel weight (kg)', type: 'number', value: 20, isPublic: true },
  { key: 'retail_point.hold_days', group: 'retail_point', label: 'Days a parcel waits for collection', type: 'number', value: 7, isPublic: true },
  { key: 'retail_point.reminder_days', group: 'retail_point', label: 'Collection reminder days', type: 'json', value: [1, 4, 6] },

  { key: 'delivery.free_threshold', group: 'delivery', label: 'Free delivery above (R)', type: 'money', value: 1000, isPublic: true },
  {
    key: 'delivery.weight_bands', group: 'delivery', label: 'Delivery fee by weight (placeholder until the Shipday price list)', type: 'json', isPublic: true,
    value: [
      { maxKg: 2, home: 99, retailPoint: 59 },
      { maxKg: 5, home: 129, retailPoint: 79 },
      { maxKg: 10, home: 169, retailPoint: 99 },
      { maxKg: 20, home: 229, retailPoint: 129 },
      { maxKg: null, home: 349, retailPoint: null },
    ],
  },

  { key: 'warehouse.handling_fee_small', group: 'warehouse', label: 'Warehouse handling, small item (R)', type: 'money', value: 8, isPublic: true },
  { key: 'warehouse.handling_fee_medium', group: 'warehouse', label: 'Warehouse handling, medium item (R)', type: 'money', value: 15, isPublic: true },
  { key: 'warehouse.handling_fee_large', group: 'warehouse', label: 'Warehouse handling, large item (R)', type: 'money', value: 30, isPublic: true },
  { key: 'warehouse.storage_free_days', group: 'warehouse', label: 'Free storage period (days)', type: 'number', value: 35, isPublic: true },
  { key: 'warehouse.storage_fee_per_item_week', group: 'warehouse', label: 'Storage after the free period (R per item per week)', type: 'money', value: 2, isPublic: true },

  { key: 'payout.frequency', group: 'payout', label: 'Payout schedule', type: 'text', value: 'Weekly', isPublic: true },
  { key: 'payout.clearance_days', group: 'payout', label: 'Days after delivery before funds are paid out', type: 'number', value: 7, isPublic: true },
  { key: 'payout.minimum', group: 'payout', label: 'Minimum payout (R)', type: 'money', value: 100, isPublic: true },

  { key: 'returns.change_of_mind_days', group: 'returns', label: 'Change-of-mind return window (days)', type: 'number', value: 7, isPublic: true },
  { key: 'returns.faulty_months', group: 'returns', label: 'Faulty goods return window (months)', type: 'number', value: 6, isPublic: true },

  { key: 'wallet.top_up_enabled', group: 'wallet', label: 'Wallet top-ups switched on', description: 'Stays off until the Reserve Bank reply.', type: 'boolean', value: false, isPublic: true },
  { key: 'wallet.max_balance', group: 'wallet', label: 'Wallet top-up limit (R)', type: 'money', value: 20000, isPublic: true },
  { key: 'wallet.part_payment_enabled', group: 'wallet', label: 'Part-payment with wallet credit allowed', type: 'boolean', value: true, isPublic: true },

  { key: 'tax.vat_rate', group: 'tax', label: 'VAT rate (%)', type: 'percent', value: 15, isPublic: true },

  { key: 'retention.unused_account_months', group: 'retention', label: 'Delete never-used accounts after (months)', type: 'number', value: 6 },
  { key: 'retention.financial_records_years', group: 'retention', label: 'Keep order and financial records for (years)', type: 'number', value: 5 },

  { key: 'catalogue.product_approval_required', group: 'catalogue', label: 'New products need admin approval before going live', type: 'boolean', value: true },
  { key: 'catalogue.new_arrival_days', group: 'catalogue', label: 'Products count as new arrivals for (days)', type: 'number', value: 30, isPublic: true },

  {
    key: 'website.banners', group: 'website', label: 'Homepage banners', type: 'json', isPublic: true,
    value: [
      { id: 'b1', title: 'Shop South Africa’s independent sellers', subtitle: 'One cart, many vendors. Free delivery on orders over R1 000.', image: '/images/hero_marketplace.jpg', ctaLabel: 'Shop now', ctaUrl: '/shop', active: true },
      { id: 'b2', title: 'Sell on Martify', subtitle: 'Reach customers in all nine provinces.', image: '/images/interest_home_living.jpg', ctaLabel: 'Apply to sell', ctaUrl: '/sell-on-martify', active: true },
    ],
  },
  {
    key: 'website.homepage', group: 'website', label: 'Homepage sections', type: 'json', isPublic: true,
    value: { showCategories: true, showFeatured: true, showNewArrivals: true, showBestSellers: true, showFeaturedVendors: true, showNewsletter: true, announcement: 'Free delivery on orders over R1 000' },
  },
];
