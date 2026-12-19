import { z } from 'zod';
import { email, password, saMobile } from '../auth/schemas';

export const PROVINCES = ['Eastern Cape', 'Free State', 'Gauteng', 'KwaZulu-Natal', 'Limpopo', 'Mpumalanga', 'North West', 'Northern Cape', 'Western Cape'] as const;
export const DOC_TYPES = ['cipc', 'id', 'bank', 'vat', 'address', 'bbbee'] as const;

const bankFields = {
  bankName: z.string().trim().min(2, 'Choose your bank.').max(60),
  accountHolder: z.string().trim().min(2, 'Required.').max(120),
  accountType: z.string().trim().min(2).max(40).default('Business cheque'),
  accountNo: z.string().trim().regex(/^\d{7,12}$/, 'Use 7–12 digits.'),
  branchCode: z.string().trim().regex(/^\d{6}$/, 'Use the 6-digit branch code.'),
};

export const bankSchema = z.object(bankFields);

const businessFields = {
  entityType: z.enum(['company', 'sole']).default('company'),
  legalName: z.string().trim().min(2, 'Required.').max(160),
  storeName: z.string().trim().min(2, 'Required.').max(80),
  registrationNo: z.string().trim().max(20).optional().default(''),
  ownerName: z.string().trim().min(2, 'Required.').max(120),
  contactName: z.string().trim().min(2, 'Required.').max(120),
  email,
  phone: saMobile,
  category: z.string().max(100).optional().default(''),
  addressLine1: z.string().trim().min(3, 'Required.').max(160),
  addressLine2: z.string().trim().max(160).optional().default(''),
  suburb: z.string().trim().max(80).optional().default(''),
  city: z.string().trim().min(2, 'Required.').max(80),
  province: z.enum(PROVINCES, { errorMap: () => ({ message: 'Choose a province.' }) }),
  postalCode: z.string().trim().regex(/^\d{4}$/, 'Use the 4-digit postal code.'),
  vatRegistered: z.boolean().default(false),
  vatNo: z.string().trim().max(20).optional().default(''),
};

type BusinessChecks = { entityType?: string; registrationNo?: string; vatRegistered?: boolean; vatNo?: string };

function businessRules(v: BusinessChecks, ctx: z.RefinementCtx) {
  if (v.entityType === 'company' && !/^\d{4}\/\d{6}\/\d{2}$/.test(v.registrationNo ?? '')) {
    ctx.addIssue({ code: 'custom', path: ['registrationNo'], message: 'Use the CIPC format, e.g. 2019/482215/07.' });
  }
  if (v.vatRegistered && !/^4\d{9}$/.test(v.vatNo ?? '')) {
    ctx.addIssue({ code: 'custom', path: ['vatNo'], message: 'SA VAT numbers are 10 digits starting with 4.' });
  }
}

export const applicationSchema = z
  .object({
    ...businessFields,
    ...bankFields,
    password: password.optional(),
    acceptTerms: z.literal(true, { errorMap: () => ({ message: 'Please accept the vendor agreement.' }) }),
  })
  .superRefine(businessRules);

export const profileSchema = z
  .object({ ...businessFields, tagline: z.string().trim().max(140).optional(), about: z.string().trim().max(2000).optional() })
  .superRefine(businessRules);

const money = z.coerce.number().positive('Enter a price.').max(10_000_000).multipleOf(0.01, 'Use at most two decimals.');

export const productSchema = z
  .object({
    name: z.string().trim().min(5, 'Use at least 5 characters.').max(160),
    brand: z.string().trim().max(80).optional().default(''),
    categoryId: z.string().min(1, 'Choose a category.'),
    subcategoryId: z.string().optional().default(''),
    sku: z.string().trim().min(1, 'Required.').max(60).regex(/^[A-Za-z0-9._-]+$/, 'Use letters, numbers, dots, dashes or underscores.'),
    barcode: z.string().trim().regex(/^(\d{8,14})?$/, 'Use 8–14 digits, or leave blank for a Martify label.').optional().default(''),
    description: z.string().trim().min(30, 'Describe the product in at least 30 characters.').max(8000),
    highlights: z.array(z.string().trim().min(1).max(160)).max(10).optional().default([]),
    specs: z.array(z.object({ label: z.string().trim().min(1).max(60), value: z.string().trim().min(1).max(200) })).max(30).optional().default([]),
    price: money,
    discountPrice: money.nullable().optional(),
    vatApplicable: z.boolean().optional().default(true),
    stockQuantity: z.coerce.number().int().min(0).max(1_000_000).default(0),
    lowStockAt: z.coerce.number().int().min(0).max(100_000).default(5),
    fulfilment: z.enum(['vendor', 'warehouse']).default('vendor'),
    sizeBand: z.enum(['small', 'medium', 'large']).default('small'),
    weightKg: z.coerce.number().positive('Needed for delivery fees.').max(1000),
    lengthCm: z.coerce.number().positive().max(1000).nullable().optional(),
    widthCm: z.coerce.number().positive().max(1000).nullable().optional(),
    heightCm: z.coerce.number().positive().max(1000).nullable().optional(),
    returnEligible: z.boolean().default(true),
    images: z.array(z.string().max(500)).max(8).default([]),
    variants: z
      .array(z.object({ name: z.string().trim().min(1).max(40), options: z.array(z.string().trim().min(1).max(40)).min(1).max(30) }))
      .max(3)
      .default([]),
    publish: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.discountPrice != null && v.discountPrice >= v.price) {
      ctx.addIssue({ code: 'custom', path: ['discountPrice'], message: 'The discount price must be lower than the selling price.' });
    }
    if (v.publish && v.images.length === 0) ctx.addIssue({ code: 'custom', path: ['images'], message: 'Add at least one photo.' });
  });

export const stockSchema = z.object({
  delta: z.coerce.number().int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, 'Enter a change other than zero.'),
  reason: z.string().trim().min(2, 'Choose a reason for the adjustment.').max(120),
});

export const shippingSchema = z
  .object({
    defaultFulfilment: z.enum(['vendor', 'warehouse']).optional(),
    homeDeliveryEnabled: z.boolean(),
    retailPointEnabled: z.boolean(),
    handlingDays: z.coerce.number().int().min(0).max(10),
    dispatchCutoff: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM.'),
    collectionWindow: z.string().trim().max(40),
    packagingNotes: z.string().trim().max(1000).optional().default(''),
    closedDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).default([]),
  })
  .refine((v) => v.homeDeliveryEnabled || v.retailPointEnabled, { message: 'Keep at least one delivery option switched on.', path: ['homeDeliveryEnabled'] });
