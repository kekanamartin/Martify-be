import type { Prisma } from '@prisma/client';
import { num } from '../../lib/http';
import type { CategoryTree } from '../catalogue/category-tree';
import { dimensionsText, variantGroups } from '../catalogue/serializers';
import { normalisePublicUrl } from '../../services/storage';

export const STATUS_LABEL = { DRAFT: 'Draft', PENDING_REVIEW: 'Pending review', PUBLISHED: 'Published', REJECTED: 'Rejected', ARCHIVED: 'Archived' } as const;
export const VENDOR_STATUS_LABEL = { PENDING: 'Pending review', APPROVED: 'Approved', REJECTED: 'Rejected', SUSPENDED: 'Suspended' } as const;
export const DOC_LABEL: Record<string, string> = {
  cipc: 'CIPC company registration (CoR 14.3)',
  id: 'Director or owner ID document',
  bank: 'Bank confirmation letter',
  vat: 'VAT registration certificate',
  address: 'Proof of business address',
  bbbee: 'B-BBEE certificate or affidavit',
};
export const DOC_STATUS_LABEL = { PENDING: 'Awaiting review', APPROVED: 'Approved', REJECTED: 'Rejected' } as const;

export const vendorProductInclude = {
  brand: true,
  images: { orderBy: { sortOrder: 'asc' as const } },
  variants: { orderBy: { createdAt: 'asc' as const } },
  inventory: true,
} satisfies Prisma.ProductInclude;

type VP = Prisma.ProductGetPayload<{ include: typeof vendorProductInclude }>;

/** A product as its vendor (or an admin) sees it, in any status. */
export function vendorProductView(p: VP, tree: CategoryTree, rates: Record<string, number>, defaultRate: number) {
  const path = tree.path(p.categoryId);
  const top = path[0];
  const sub = path.length > 1 ? path[path.length - 1] : undefined;
  const warehouseStock = p.inventory.reduce((s, i) => s + i.quantityOnHand, 0);
  const reserved = p.inventory.reduce((s, i) => s + i.quantityReserved, 0);
  const totalStock = p.stockQuantity + warehouseStock;
  const available = Math.max(0, totalStock - reserved);
  const price = num(p.effectivePrice)!;
  const regular = num(p.price)!;
  return {
    id: p.slug,
    uuid: p.id,
    status: STATUS_LABEL[p.status],
    statusCode: p.status,
    statusReason: p.statusReason,
    name: p.name,
    brand: p.brand?.name ?? '',
    categoryId: top?.slug ?? '',
    subcategoryId: sub?.slug ?? '',
    categoryName: path.map((c) => c.name).join(' › '),
    commissionRate: (rates[top?.slug ?? ''] ?? defaultRate) / 100,
    sku: p.sku,
    barcode: p.barcode ?? '',
    description: p.description,
    highlights: p.highlights,
    specs: p.specs,
    price,
    regularPrice: regular,
    discountPrice: num(p.discountPrice),
    compareAt: p.discountPrice != null ? regular : null,
    vatApplicable: p.vatApplicable,
    fulfilment: p.fulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
    sizeBand: p.sizeBand.toLowerCase(),
    vendorStock: p.stockQuantity,
    warehouseStock,
    reserved,
    totalStock,
    available,
    lowStockAt: p.lowStockAt,
    lowStock: available <= p.lowStockAt,
    weightKg: num(p.weightKg),
    lengthCm: num(p.lengthCm),
    widthCm: num(p.widthCm),
    heightCm: num(p.heightCm),
    dimensions: dimensionsText(p),
    returnable: p.returnEligible,
    featured: p.featured,
    images: p.images.map((i) => normalisePublicUrl(i.url)),
    image: normalisePublicUrl(p.images[0]?.url ?? null),
    variants: variantGroups(p.variants),
    /** Each sellable option with its id (used when sending stock to a warehouse). */
    variantRows: p.variants.map((v) => ({ id: v.id, sku: v.sku, options: (v.options ?? {}) as Record<string, string> })),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

type VendorFull = Prisma.VendorGetPayload<{ include: { bankAccount: true; documents: true; shipping: true; mainCategory: true } }>;

/** Vendor profile without secrets (bank account number is never returned, only the last 4 digits). */
export function vendorProfileView(v: VendorFull) {
  return {
    id: v.slug,
    uuid: v.id,
    applicationId: v.applicationRef,
    status: VENDOR_STATUS_LABEL[v.status],
    statusCode: v.status,
    statusReason: v.statusReason,
    submittedAt: v.submittedAt.toISOString(),
    reviewedAt: v.reviewedAt?.toISOString() ?? null,
    storeName: v.businessName,
    legalName: v.registeredName,
    entityType: v.entityType,
    registrationNo: v.registrationNumber ?? '',
    ownerName: v.ownerName,
    contactName: v.contactPerson,
    email: v.email,
    phone: v.mobile,
    vatRegistered: v.vatRegistered,
    vatNo: v.vatNumber ?? '',
    category: v.mainCategory?.slug ?? '',
    tagline: v.tagline ?? '',
    about: v.about ?? '',
    featured: v.featured,
    dispatchAddress: { line1: v.addressLine1, line2: v.addressLine2 ?? '', suburb: v.suburb ?? '', city: v.city, province: v.province, postalCode: v.postalCode },
    bank: v.bankAccount
      ? {
          bankName: v.bankAccount.bankName,
          accountHolder: v.bankAccount.accountHolder,
          accountType: v.bankAccount.accountType,
          branchCode: v.bankAccount.branchCode,
          accountLast4: v.bankAccount.accountLast4,
          verified: v.bankAccount.verified,
          verifiedAt: v.bankAccount.verifiedAt?.toISOString() ?? null,
        }
      : null,
    documents: v.documents
      .sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime())
      .map((d) => ({ id: d.id, kind: d.type, type: DOC_LABEL[d.type] ?? d.type, file: d.originalName, size: d.sizeBytes, status: DOC_STATUS_LABEL[d.status], statusCode: d.status, note: d.note, uploadedAt: d.uploadedAt.toISOString().slice(0, 10) })),
    shipping: v.shipping ? shippingView(v.shipping) : null,
  };
}

export function shippingView(s: Prisma.VendorShippingPreferenceGetPayload<object>) {
  return {
    defaultFulfilment: s.defaultFulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
    homeDeliveryEnabled: s.homeDeliveryEnabled,
    retailPointEnabled: s.retailPointEnabled,
    handlingDays: s.handlingDays,
    dispatchCutoff: s.dispatchCutoff,
    collectionWindow: s.collectionWindow,
    packagingNotes: s.packagingNotes ?? '',
    closedDates: s.closedDates,
  };
}
