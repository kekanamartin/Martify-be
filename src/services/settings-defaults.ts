/**
 * Default commercial rules and website content ("Recommended answers used until
 * Martin confirms" in the 4-Module Build Plan). They are written to the settings
 * table by the seed and edited from Admin → Settings afterwards. Code reads the
 * table through services/settings.ts and never uses these numbers directly.
 */
export interface SettingDef {
  key: string;
  group: 'commission' | 'retail_point' | 'delivery' | 'warehouse' | 'payout' | 'returns' | 'wallet' | 'tax' | 'retention' | 'catalogue' | 'website' | 'checkout' | 'promotions' | 'support';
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
  { key: 'commission.category_rates', group: 'commission', label: 'Starting commission by category (%)', description: 'Only used to fill the Commissions page the first time. Live rates, with their history, are changed on the Commissions page.', type: 'json', value: DEFAULT_CATEGORY_COMMISSION, isPublic: true },
  { key: 'commission.default_rate', group: 'commission', label: 'Default commission (%)', description: 'Used for categories without their own rate.', type: 'percent', value: 12, isPublic: true },
  { key: 'commission.vendor_monthly_fee', group: 'commission', label: 'Vendor monthly fee (R)', type: 'money', value: 0, isPublic: true },

  { key: 'retail_point.collection_fee', group: 'retail_point', label: 'Retail Point earning per collection (R)', type: 'money', value: 10 },
  { key: 'retail_point.return_fee', group: 'retail_point', label: 'Retail Point earning per return (R)', type: 'money', value: 10 },
  { key: 'retail_point.max_parcel_kg', group: 'retail_point', label: 'Maximum Retail Point parcel weight (kg)', type: 'number', value: 20, isPublic: true },
  { key: 'retail_point.hold_days', group: 'retail_point', label: 'Days a parcel waits for collection', type: 'number', value: 7, isPublic: true },
  { key: 'retail_point.otp_digits', group: 'retail_point', label: 'Collection code length (digits)', type: 'number', value: 6 },
  { key: 'retail_point.otp_max_attempts', group: 'retail_point', label: 'Wrong collection codes allowed before a lock', type: 'number', value: 5 },
  { key: 'retail_point.otp_lock_minutes', group: 'retail_point', label: 'Minutes a parcel is locked after too many wrong codes', type: 'number', value: 30 },
  { key: 'retail_point.reminder_days', group: 'retail_point', label: 'Collection reminder days', type: 'json', value: [1, 4, 6] },

  {
    key: 'delivery.fee_mode', group: 'delivery', label: 'How the delivery fee is charged', type: 'text', isPublic: true, value: 'per_order',
    description: '"per_order": one fee for the whole checkout, from the total weight (shared between the vendor parcels by weight). "per_vendor": one fee for each vendor parcel.',
  },
  { key: 'delivery.max_attempts', group: 'delivery', label: 'Delivery attempts before a parcel is sent back', type: 'number', value: 2 },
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

  {
    key: 'warehouse.choice_mode', group: 'warehouse', label: 'How the fulfilling warehouse is chosen', type: 'text',
    description: '"nearest": the customer’s province first, then the nearest province that has all the items. "most_stock": the warehouse with the most stock.',
    value: 'nearest',
  },
  {
    key: 'warehouse.province_proximity', group: 'warehouse', label: 'Nearest provinces, in order', type: 'json',
    description: 'For each province code, the other provinces from nearest to furthest. Used when the customer’s own province cannot supply the whole parcel.',
    value: {
      GP: ['MP', 'NW', 'FS', 'LP', 'KZN', 'NC', 'EC', 'WC'],
      LP: ['GP', 'MP', 'NW', 'FS', 'KZN', 'NC', 'EC', 'WC'],
      MP: ['GP', 'KZN', 'LP', 'FS', 'NW', 'EC', 'NC', 'WC'],
      KZN: ['FS', 'MP', 'EC', 'GP', 'LP', 'NW', 'NC', 'WC'],
      WC: ['NC', 'EC', 'FS', 'NW', 'GP', 'KZN', 'MP', 'LP'],
      EC: ['KZN', 'FS', 'WC', 'NC', 'GP', 'NW', 'MP', 'LP'],
      FS: ['GP', 'NW', 'NC', 'KZN', 'EC', 'MP', 'LP', 'WC'],
      NW: ['GP', 'FS', 'NC', 'LP', 'MP', 'KZN', 'EC', 'WC'],
      NC: ['WC', 'NW', 'FS', 'EC', 'GP', 'KZN', 'MP', 'LP'],
    },
  },
  { key: 'warehouse.adjustment_reasons', group: 'warehouse', label: 'Reasons for a stock adjustment', type: 'json', value: ['Stock count correction', 'Damaged', 'Lost or missing', 'Found', 'Expired', 'Other'] },
  { key: 'warehouse.handling_fee_small', group: 'warehouse', label: 'Warehouse handling, small item (R)', type: 'money', value: 8, isPublic: true },
  { key: 'warehouse.handling_fee_medium', group: 'warehouse', label: 'Warehouse handling, medium item (R)', type: 'money', value: 15, isPublic: true },
  { key: 'warehouse.handling_fee_large', group: 'warehouse', label: 'Warehouse handling, large item (R)', type: 'money', value: 30, isPublic: true },
  { key: 'warehouse.storage_free_days', group: 'warehouse', label: 'Free storage period (days)', type: 'number', value: 35, isPublic: true },
  { key: 'warehouse.storage_fee_per_item_week', group: 'warehouse', label: 'Storage after the free period (R per item per week)', type: 'money', value: 2, isPublic: true },

  { key: 'payout.frequency', group: 'payout', label: 'Payout schedule', type: 'text', value: 'Weekly', isPublic: true },
  { key: 'payout.clearance_days', group: 'payout', label: 'Days after delivery before funds are paid out', type: 'number', value: 7, isPublic: true },
  { key: 'payout.minimum', group: 'payout', label: 'Minimum payout (R)', type: 'money', value: 100, isPublic: true },
  { key: 'payout.run_weekday', group: 'payout', label: 'Payout run day (1 = Monday … 7 = Sunday)', type: 'number', value: 5 },
  { key: 'delivery.courier_cost', group: 'delivery', label: 'What Martify pays a delivery partner per home delivery (R)', description: '0 means the courier is paid outside the platform and nothing is recorded.', type: 'money', value: 0 },

  { key: 'returns.change_of_mind_days', group: 'returns', label: 'Change-of-mind return window (days)', type: 'number', value: 7, isPublic: true },
  { key: 'returns.faulty_months', group: 'returns', label: 'Faulty goods return window (months)', type: 'number', value: 6, isPublic: true },
  { key: 'returns.refund_destination', group: 'returns', label: 'Where refunds go', description: 'ORIGINAL sends the money back to how the customer paid. WALLET puts every refund in the customer wallet.', type: 'text', value: 'ORIGINAL' },
  { key: 'returns.refund_delivery_on_change_of_mind', group: 'returns', label: 'Refund the delivery fee on a change-of-mind return', type: 'boolean', value: false },
  { key: 'returns.card_refund_days', group: 'returns', label: 'Days a payment can be refunded to the card or bank', description: 'After this the refund goes to the wallet instead.', type: 'number', value: 180 },

  { key: 'wallet.top_up_enabled', group: 'wallet', label: 'Wallet top-ups switched on', description: 'Stays off until the Reserve Bank reply.', type: 'boolean', value: false, isPublic: true },
  { key: 'wallet.max_balance', group: 'wallet', label: 'Wallet top-up limit (R)', type: 'money', value: 20000, isPublic: true },
  { key: 'wallet.part_payment_enabled', group: 'wallet', label: 'Part-payment with wallet credit allowed', type: 'boolean', value: true, isPublic: true },

  { key: 'tax.vat_rate', group: 'tax', label: 'VAT rate (%)', type: 'percent', value: 15, isPublic: true },
  { key: 'tax.martify_vat_registered', group: 'tax', label: 'Martify is VAT registered (VAT on delivery fees)', description: 'Off until Martify’s VAT number is confirmed. When on, delivery fees include VAT.', type: 'boolean', value: false, isPublic: true },
  { key: 'tax.invoice_seller_note', group: 'tax', label: 'Agent wording on invoices', type: 'text', value: 'Sold by the vendor named above. Martify (Pty) Ltd [registration and VAT number to be confirmed] acts as agent and collects payment on the vendor’s behalf.' },

  { key: 'checkout.reservation_minutes', group: 'checkout', label: 'Minutes stock is held for an unpaid order', description: 'After this time an unpaid order is cancelled and its stock goes back on sale.', type: 'number', value: 30, isPublic: true },
  { key: 'checkout.max_quantity_per_line', group: 'checkout', label: 'Largest quantity of one product per order', type: 'number', value: 20, isPublic: true },
  { key: 'checkout.cooling_off_days', group: 'checkout', label: 'Cooling-off period shown at checkout (days)', description: 'Electronic Communications and Transactions Act, section 44.', type: 'number', value: 7, isPublic: true },

  { key: 'promotions.coupon_max_percent', group: 'promotions', label: 'Largest percentage a coupon may give (%)', type: 'percent', value: 50 },
  { key: 'promotions.coupon_max_fixed', group: 'promotions', label: 'Largest fixed coupon amount (R)', type: 'money', value: 1000 },
  { key: 'promotions.coupon_max_per_customer', group: 'promotions', label: 'Highest per-customer use limit a coupon may have', type: 'number', value: 10 },
  { key: 'promotions.max_promo_discount_percent', group: 'promotions', label: 'Largest promotion discount off the normal price (%)', type: 'percent', value: 80 },

  { key: 'support.ticket_categories', group: 'support', label: 'Support ticket categories', type: 'json', isPublic: true, value: ['Order and delivery', 'Payment', 'Returns and refunds', 'Product question', 'Account', 'Other'] },

  { key: 'retention.unused_account_months', group: 'retention', label: 'Delete never-used accounts after (months)', type: 'number', value: 6 },
  { key: 'retention.unused_accounts_dry_run', group: 'retention', label: 'Never-used accounts: only list them, do not delete', description: 'While this is on, the nightly clean-up only writes down what it would remove. Switch it off when you are happy with the list.', type: 'boolean', value: true },
  { key: 'retention.financial_records_years', group: 'retention', label: 'Keep order and financial records for (years)', type: 'number', value: 5 },
  { key: 'retention.deletion_grace_days', group: 'retention', label: 'Days before a delete-my-account request is carried out', description: 'The customer can cancel the request during this time.', type: 'number', value: 7, isPublic: true },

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
