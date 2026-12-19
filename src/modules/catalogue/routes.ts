import { z } from 'zod';
import { secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import * as svc from './service';

const r = secureRouter('');

const boolish = z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).transform((v) => v === true || v === 'true' || v === '1');
export const productQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().max(100).optional(),
  subcategory: z.string().max(100).optional(),
  brand: z.string().max(100).optional(),
  vendor: z.string().max(100).optional(),
  collection: z.enum(['new', 'best-seller', 'deal', 'special', 'featured', 'one-day-only']).optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  onSale: boolish.optional(),
  inStock: boolish.optional(),
  retailPointOnly: boolish.optional(),
  ids: z.string().max(2000).optional().transform((v) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 50) : undefined)),
  sort: z.enum(['featured', 'best-selling', 'price-asc', 'price-desc', 'newest', 'rating', 'relevance']).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(48).default(12),
});

r.get('/categories', 'public', asyncHandler(async (_req, res) => {
  res.json({ items: await svc.listPublicCategories() });
}));

r.get('/categories/:slug', 'public', asyncHandler(async (req, res) => {
  res.json(await svc.getPublicCategory(String(req.params.slug)));
}));

r.get('/brands', 'public', asyncHandler(async (_req, res) => {
  const brands = await prisma.brand.findMany({ where: { status: 'APPROVED' }, orderBy: { name: 'asc' } });
  res.json({ items: brands.map((b) => ({ id: b.slug, name: b.name, logo: b.logoUrl })) });
}));

r.get('/products', 'public', validate(productQuerySchema, 'query'), asyncHandler(async (req, res) => {
  res.json(await svc.searchProducts(req.query as unknown as svc.ProductQuery));
}));

r.get('/products/suggest', 'public', validate(z.object({ q: z.string().max(120).default('') }), 'query'), asyncHandler(async (req, res) => {
  res.json(await svc.suggest(String((req.query as { q: string }).q)));
}));

r.get('/products/:slug', 'public', asyncHandler(async (req, res) => {
  res.json(await svc.getPublicProduct(String(req.params.slug)));
}));

r.get('/vendors', 'public', validate(z.object({ featured: boolish.optional() }), 'query'), asyncHandler(async (req, res) => {
  res.json({ items: await svc.listPublicVendors((req.query as { featured?: boolean }).featured) });
}));

r.get('/vendors/:slug', 'public', asyncHandler(async (req, res) => {
  res.json(await svc.getPublicVendor(String(req.params.slug)));
}));

export default r;
