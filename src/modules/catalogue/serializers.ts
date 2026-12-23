import type { Brand, Category, Inventory, Product, ProductImage, ProductVariant, Vendor } from '@prisma/client';
import { num } from '../../lib/http';
import type { CategoryTree } from './category-tree';
import { normalisePublicUrl } from '../../services/storage';

export type ProductWithRelations = Product & {
  vendor: Pick<Vendor, 'id' | 'slug' | 'businessName' | 'city' | 'province' | 'vatRegistered' | 'status'>;
  brand: Brand | null;
  images: ProductImage[];
  variants?: ProductVariant[];
  inventory?: Pick<Inventory, 'quantityOnHand' | 'quantityReserved' | 'warehouseId'>[];
};

export const productInclude = {
  vendor: { select: { id: true, slug: true, businessName: true, city: true, province: true, vatRegistered: true, status: true } },
  brand: true,
  images: { orderBy: { sortOrder: 'asc' as const } },
  variants: { where: { active: true }, orderBy: { createdAt: 'asc' as const } },
  inventory: { select: { quantityOnHand: true, quantityReserved: true, warehouseId: true } },
};

export function warehouseStock(p: ProductWithRelations) {
  return (p.inventory ?? []).reduce((s, i) => s + Math.max(0, i.quantityOnHand - i.quantityReserved), 0);
}

export function dimensionsText(p: Product) {
  const parts = [p.lengthCm, p.widthCm, p.heightCm].map((v) => num(v));
  return parts.every((v) => v != null) ? `${parts.join(' × ')} cm` : '';
}

/** Groups variant option maps into [{ name: 'Colour', options: ['Navy', 'Sand'] }]. */
export function variantGroups(variants: ProductVariant[] = []) {
  const groups = new Map<string, Set<string>>();
  for (const v of variants) {
    for (const [k, val] of Object.entries((v.options ?? {}) as Record<string, string>)) {
      if (!groups.has(k)) groups.set(k, new Set());
      groups.get(k)!.add(String(val));
    }
  }
  return [...groups].map(([name, set]) => ({ name, options: [...set] }));
}

export interface CollectionRules {
  newArrivalDays: number;
}

/** Product as the storefront sees it (matches the frontend's Product shape). */
export function productCard(p: ProductWithRelations, tree: CategoryTree, rules: CollectionRules) {
  const path = tree.path(p.categoryId);
  const top = path[0];
  const sub = path.length > 1 ? path[path.length - 1] : undefined;
  const price = num(p.effectivePrice)!;
  const original = num(p.price)!;
  const discounted = p.discountPrice != null && price < original;
  const collections: string[] = [];
  if (discounted) collections.push('deal', 'special');
  if (Date.now() - p.createdAt.getTime() < rules.newArrivalDays * 86400000) collections.push('new');
  if (p.soldCount >= 50) collections.push('best-seller');
  if (p.featured) collections.push('featured');
  const stock = p.stockQuantity + warehouseStock(p);
  return {
    id: p.slug,
    uuid: p.id,
    sku: p.sku,
    barcode: p.barcode,
    name: p.name,
    vendorId: p.vendor.slug,
    vendorName: p.vendor.businessName,
    categoryId: top?.slug,
    categoryName: top?.name,
    subcategoryId: sub?.slug ?? null,
    subcategoryName: sub?.name ?? null,
    brand: p.brand?.name ?? null,
    brandId: p.brand?.slug ?? null,
    price,
    compareAt: discounted ? original : null,
    rating: num(p.ratingAvg) ?? 0,
    reviewCount: p.reviewCount,
    stock,
    inStock: stock > 0,
    sold: p.soldCount,
    images: p.images.map((i) => normalisePublicUrl(i.url)),
    image: normalisePublicUrl(p.images[0]?.url ?? null),
    weightKg: num(p.weightKg),
    dimensions: dimensionsText(p),
    returnable: p.returnEligible,
    vatApplicable: p.vatApplicable && p.vendor.vatRegistered,
    fulfilment: p.fulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
    collections,
    featured: p.featured,
    createdAt: p.createdAt.toISOString(),
  };
}

export function productDetail(p: ProductWithRelations & { description: string }, tree: CategoryTree, rules: CollectionRules) {
  return {
    ...productCard(p, tree, rules),
    description: p.description,
    highlights: p.highlights,
    specs: (p.specs ?? []) as { label: string; value: string }[],
    variants: variantGroups(p.variants),
    variantList: (p.variants ?? []).map((v) => ({ id: v.id, sku: v.sku, options: v.options, price: num(v.price), stock: v.stockQuantity })),
    lengthCm: num(p.lengthCm),
    widthCm: num(p.widthCm),
    heightCm: num(p.heightCm),
    breadcrumb: tree.path(p.categoryId).map((c) => ({ id: c.slug, name: c.name })),
  };
}

export function categoryView(c: Category, tree: CategoryTree, counts: Map<string, number>, rates: Record<string, number>, defaultRate: number) {
  const total = (id: string) => tree.descendantIds(id).reduce((s, d) => s + (counts.get(d) ?? 0), 0);
  const kids = (tree.children.get(c.id) ?? []).filter((k) => k.active);
  return {
    id: c.slug,
    uuid: c.id,
    name: c.name,
    tagline: c.tagline,
    image: c.imageUrl,
    icon: c.icon,
    productCount: total(c.id),
    commissionRate: (rates[tree.root(c.id)?.slug ?? c.slug] ?? defaultRate) / 100,
    subcategories: kids.map((k) => ({ id: k.slug, uuid: k.id, name: k.name, productCount: total(k.id), hasChildren: (tree.children.get(k.id) ?? []).some((x) => x.active) })),
  };
}
