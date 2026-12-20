import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { notFound } from '../../lib/errors';
import { pageOf } from '../../lib/http';
import { getSettings } from '../../services/settings';
import { CategoryTree } from './category-tree';
import { categoryView, productCard, productDetail, productInclude, type CollectionRules } from './serializers';
import { withPromotions } from '../commerce/promotions-service';

/**
 * The database sorts by the normal price; a live promotion can lower the shown price, so the page
 * is re-sorted by the shown price. (Across pages a promoted item keeps its normal-price position.)
 */
function sortByShownPrice<T extends { price: number }>(items: T[], sort?: string) {
  if (sort !== 'price-asc' && sort !== 'price-desc') return items;
  const dir = sort === 'price-asc' ? 1 : -1;
  return [...items].sort((a, b) => (a.price - b.price) * dir);
}

/** The only rule for what customers may see: published product, approved vendor, visible category. */
export const PUBLIC_PRODUCT_WHERE: Prisma.ProductWhereInput = {
  status: 'PUBLISHED',
  vendor: { status: 'APPROVED' },
  category: { active: true },
};

export interface ProductQuery {
  q?: string;
  category?: string;
  subcategory?: string;
  brand?: string;
  vendor?: string;
  collection?: 'new' | 'best-seller' | 'deal' | 'special' | 'featured' | 'one-day-only';
  minPrice?: number;
  maxPrice?: number;
  minRating?: number;
  onSale?: boolean;
  inStock?: boolean;
  retailPointOnly?: boolean;
  ids?: string[];
  sort?: 'featured' | 'best-selling' | 'price-asc' | 'price-desc' | 'newest' | 'rating' | 'relevance';
  page: number;
  pageSize: number;
}

async function rules(): Promise<CollectionRules & { maxParcelKg: number }> {
  const s = await getSettings(['catalogue.new_arrival_days', 'retail_point.max_parcel_kg']);
  return { newArrivalDays: Number(s['catalogue.new_arrival_days'] ?? 30), maxParcelKg: Number(s['retail_point.max_parcel_kg'] ?? 20) };
}

export async function searchProducts(query: ProductQuery) {
  const tree = await CategoryTree.load();
  const r = await rules();
  const and: Prisma.ProductWhereInput[] = [PUBLIC_PRODUCT_WHERE, { categoryId: { in: visibleCategoryIds(tree) } }];

  const catSlug = query.subcategory ?? query.category;
  if (catSlug) {
    const cat = tree.bySlug.get(catSlug);
    if (!cat || !tree.isVisible(cat.id)) return { ...pageOf([], 0, query.page, query.pageSize), facets: { brands: [], priceRange: null } };
    const ids = tree.descendantIds(cat.id, true);
    and.push({ OR: [{ categoryId: { in: ids } }, { extraCategories: { some: { categoryId: { in: ids } } } }] });
  }
  if (query.brand) and.push({ brand: { OR: [{ slug: query.brand }, { name: { equals: query.brand, mode: 'insensitive' } }] } });
  if (query.vendor) and.push({ vendor: { slug: query.vendor } });
  if (query.ids?.length) and.push({ slug: { in: query.ids } });
  if (query.minPrice != null) and.push({ effectivePrice: { gte: query.minPrice } });
  if (query.maxPrice != null) and.push({ effectivePrice: { lte: query.maxPrice } });
  if (query.minRating) and.push({ ratingAvg: { gte: query.minRating } });
  if (query.onSale || query.collection === 'deal' || query.collection === 'special' || query.collection === 'one-day-only') and.push({ discountPrice: { not: null } });
  if (query.collection === 'featured') and.push({ featured: true });
  if (query.collection === 'best-seller') and.push({ soldCount: { gte: 50 } });
  if (query.collection === 'new') and.push({ createdAt: { gte: new Date(Date.now() - r.newArrivalDays * 86400000) } });
  if (query.retailPointOnly) and.push({ weightKg: { lte: r.maxParcelKg } });
  if (query.inStock) and.push({ OR: [{ stockQuantity: { gt: 0 } }, { inventory: { some: { quantityOnHand: { gt: 0 } } } }] });

  const words = (query.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
  for (const w of words) {
    const c = { contains: w, mode: 'insensitive' as const };
    and.push({
      OR: [
        { name: c }, { description: c }, { sku: c }, { barcode: w },
        { brand: { name: c } }, { vendor: { businessName: c } }, { category: { name: c } }, { category: { parent: { name: c } } },
      ],
    });
  }

  const sorts: Record<NonNullable<ProductQuery['sort']>, Prisma.ProductOrderByWithRelationInput[]> = {
    featured: [{ featured: 'desc' }, { soldCount: 'desc' }, { createdAt: 'desc' }],
    relevance: [{ featured: 'desc' }, { soldCount: 'desc' }, { createdAt: 'desc' }],
    'best-selling': [{ soldCount: 'desc' }, { createdAt: 'desc' }],
    'price-asc': [{ effectivePrice: 'asc' }, { createdAt: 'desc' }],
    'price-desc': [{ effectivePrice: 'desc' }, { createdAt: 'desc' }],
    newest: [{ createdAt: 'desc' }],
    rating: [{ ratingAvg: 'desc' }, { reviewCount: 'desc' }],
  };
  const orderBy = sorts[query.sort ?? (query.collection === 'new' ? 'newest' : query.collection === 'best-seller' ? 'best-selling' : 'featured')];

  const where = { AND: and };
  const [total, rows, brandRows, priceAgg] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({ where, include: productInclude, orderBy, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.product.groupBy({ by: ['brandId'], where, _count: true }),
    prisma.product.aggregate({ where, _min: { effectivePrice: true }, _max: { effectivePrice: true } }),
  ]);
  const brandIds = brandRows.map((b) => b.brandId).filter((x): x is string => Boolean(x));
  const brands = brandIds.length ? await prisma.brand.findMany({ where: { id: { in: brandIds } } }) : [];
  return {
    ...pageOf(sortByShownPrice(await withPromotions(rows.map((p) => productCard(p, tree, r))), query.sort), total, query.page, query.pageSize),
    facets: {
      brands: brands.map((b) => ({ id: b.slug, name: b.name, count: brandRows.find((x) => x.brandId === b.id)?._count ?? 0 })).sort((a, b) => b.count - a.count),
      priceRange: priceAgg._min?.effectivePrice != null ? { min: Number(priceAgg._min.effectivePrice), max: Number(priceAgg._max?.effectivePrice) } : null,
    },
  };
}

export async function getPublicProduct(slugOrId: string) {
  const tree = await CategoryTree.load();
  const r = await rules();
  const isUuid = /^[0-9a-f-]{36}$/i.test(slugOrId);
  const p = await prisma.product.findFirst({
    where: { AND: [PUBLIC_PRODUCT_WHERE, isUuid ? { id: slugOrId } : { slug: slugOrId }] },
    include: { ...productInclude, vendor: { select: { ...productInclude.vendor.select, tagline: true, createdAt: true, logoUrl: true } } },
  });
  if (!p || !tree.isVisible(p.categoryId)) throw notFound('Product');
  const root = tree.root(p.categoryId);
  const related = await prisma.product.findMany({
    where: { AND: [PUBLIC_PRODUCT_WHERE, { id: { not: p.id } }, { OR: [{ categoryId: { in: tree.descendantIds(root.id, true) } }, { vendorId: p.vendorId }] }] },
    include: productInclude,
    orderBy: [{ soldCount: 'desc' }],
    take: 4,
  });
  const v = p.vendor as typeof p.vendor & { tagline: string | null; createdAt: Date; logoUrl: string | null };
  const [withPromo] = await withPromotions([productDetail(p, tree, r)]);
  return {
    ...withPromo,
    vendor: { id: v.slug, name: v.businessName, city: v.city, province: v.province, vatRegistered: v.vatRegistered, tagline: v.tagline, joined: v.createdAt.toISOString().slice(0, 10), logo: v.logoUrl },
    category: { id: root.slug, name: root.name },
    related: await withPromotions(related.map((x) => productCard(x, tree, r))),
  };
}

export async function listPublicCategories() {
  const tree = await CategoryTree.load();
  const s = await getSettings(['commission.category_rates', 'commission.default_rate']);
  const counts = await publishedCounts();
  const rates = (s['commission.category_rates'] ?? {}) as Record<string, number>;
  return (tree.children.get(null) ?? []).filter((c) => c.active).map((c) => categoryView(c, tree, counts, rates, Number(s['commission.default_rate'] ?? 12)));
}

export async function getPublicCategory(slug: string) {
  const tree = await CategoryTree.load();
  const c = tree.bySlug.get(slug);
  if (!c || !tree.isVisible(c.id)) throw notFound('Category');
  const s = await getSettings(['commission.category_rates', 'commission.default_rate']);
  const counts = await publishedCounts();
  return {
    ...categoryView(c, tree, counts, (s['commission.category_rates'] ?? {}) as Record<string, number>, Number(s['commission.default_rate'] ?? 12)),
    breadcrumb: tree.path(c.id).map((x) => ({ id: x.slug, name: x.name })),
    parentId: c.parentId ? tree.byId.get(c.parentId)?.slug ?? null : null,
  };
}

/** Categories whose whole path is switched on (a switched-off parent hides everything below it). */
export function visibleCategoryIds(tree: CategoryTree) {
  return [...tree.byId.keys()].filter((id) => tree.isVisible(id));
}

async function publishedCounts() {
  const rows = await prisma.product.groupBy({ by: ['categoryId'], where: PUBLIC_PRODUCT_WHERE, _count: true });
  return new Map(rows.map((r) => [r.categoryId, r._count]));
}

export async function suggest(q: string) {
  const term = q.trim();
  if (!term) return { products: [], categories: [] };
  const res = await searchProducts({ q: term, page: 1, pageSize: 5 });
  const cats = await prisma.category.findMany({ where: { active: true, name: { contains: term, mode: 'insensitive' } }, take: 3 });
  return { products: res.items, categories: cats.map((c) => ({ id: c.slug, name: c.name })) };
}

export async function listPublicVendors(featured?: boolean) {
  const rows = await prisma.vendor.findMany({
    where: { status: 'APPROVED', ...(featured ? { featured: true } : {}) },
    orderBy: [{ featured: 'desc' }, { businessName: 'asc' }],
    include: { _count: { select: { products: { where: { status: 'PUBLISHED' } } } }, shipping: true },
  });
  const ratings = await vendorRatings(rows.map((v) => v.id));
  return rows.map((v) => vendorPublic(v, ratings.get(v.id)));
}

/** A vendor's rating from the real published reviews of its products (weighted by review count). */
export async function vendorRatings(vendorIds: string[]) {
  const groups = await prisma.product.groupBy({ by: ['vendorId'], where: { vendorId: { in: vendorIds }, status: 'PUBLISHED', reviewCount: { gt: 0 } }, _sum: { reviewCount: true } });
  const products = await prisma.product.findMany({ where: { vendorId: { in: vendorIds }, status: 'PUBLISHED', reviewCount: { gt: 0 } }, select: { vendorId: true, ratingAvg: true, reviewCount: true } });
  const out = new Map<string, { rating: number; reviewCount: number }>();
  for (const g of groups) {
    const mine = products.filter((p) => p.vendorId === g.vendorId);
    const count = g._sum.reviewCount ?? 0;
    const total = mine.reduce((n, p) => n + Number(p.ratingAvg) * p.reviewCount, 0);
    if (count > 0) out.set(g.vendorId, { rating: Math.round((total / count) * 10) / 10, reviewCount: count });
  }
  return out;
}

export function vendorPublic(v: Prisma.VendorGetPayload<{ include: { _count: { select: { products: true } }; shipping: true } }>, stats?: { rating: number; reviewCount: number }) {
  return {
    id: v.slug,
    name: v.businessName,
    city: v.city,
    province: v.province,
    joined: v.createdAt.toISOString().slice(0, 10),
    rating: stats?.rating ?? null,
    reviewCount: stats?.reviewCount ?? 0,
    fulfilment: v.shipping?.defaultFulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
    vatRegistered: v.vatRegistered,
    featured: v.featured,
    tagline: v.tagline ?? '',
    about: v.about ?? '',
    cover: v.coverUrl ?? '/images/hero_marketplace.jpg',
    logo: v.logoUrl,
    productCount: v._count.products,
  };
}

export async function getPublicVendor(slug: string) {
  const v = await prisma.vendor.findFirst({
    where: { slug, status: 'APPROVED' },
    include: { _count: { select: { products: { where: { status: 'PUBLISHED' } } } }, shipping: true },
  });
  if (!v) throw notFound('Vendor');
  const products = await searchProducts({ vendor: slug, page: 1, pageSize: 48 });
  const ratings = await vendorRatings([v.id]);
  return { ...vendorPublic(v, ratings.get(v.id)), products: products.items };
}
