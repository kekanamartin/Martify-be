import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { slugify } from '../../lib/slug';
import { audit } from '../../services/audit';
import { CategoryTree } from '../catalogue/category-tree';
import { vendorProductInclude, vendorProductView } from '../vendor/serializers';
import { productViewContext } from '../vendor/service';
import { adminRouter as r } from './router';

// ───────────────────────────── categories (unlimited depth, admin managed)

r.get('/categories', perm('catalogue.manage', 'products.read'), asyncHandler(async (_req, res) => {
  const tree = await CategoryTree.load();
  const counts = new Map((await prisma.product.groupBy({ by: ['categoryId'], where: { status: { not: 'ARCHIVED' } }, _count: true })).map((c) => [c.categoryId, c._count]));
  const node = (id: string): unknown => {
    const c = tree.byId.get(id)!;
    return {
      id: c.id,
      slug: c.slug,
      name: c.name,
      tagline: c.tagline,
      image: c.imageUrl,
      icon: c.icon,
      sortOrder: c.sortOrder,
      active: c.active,
      parentId: c.parentId,
      productCount: tree.descendantIds(c.id).reduce((s, d) => s + (counts.get(d) ?? 0), 0),
      children: (tree.children.get(c.id) ?? []).map((k) => node(k.id)),
    };
  };
  res.json({ items: (tree.children.get(null) ?? []).map((c) => node(c.id)) });
}));

const categorySchema = z.object({
  name: z.string().trim().min(2, 'Required.').max(80),
  slug: z.string().trim().max(80).regex(/^[a-z0-9-]*$/, 'Use lowercase letters, numbers and dashes.').optional(),
  parentId: z.string().uuid().nullable().optional(),
  tagline: z.string().trim().max(160).nullable().optional(),
  image: z.string().trim().max(500).nullable().optional(),
  icon: z.string().trim().max(60).nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).optional(),
  active: z.boolean().optional(),
});

const categoryData = (b: z.infer<typeof categorySchema>) => ({
  name: b.name,
  tagline: b.tagline ?? null,
  imageUrl: b.image ?? null,
  icon: b.icon ?? null,
  ...(b.sortOrder != null ? { sortOrder: b.sortOrder } : {}),
  ...(b.active != null ? { active: b.active } : {}),
});

r.post('/categories', perm('catalogue.manage'), validate(categorySchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof categorySchema>;
  if (b.parentId && !(await prisma.category.findUnique({ where: { id: b.parentId } }))) throw unprocessable('Parent category not found.');
  const created = await prisma.$transaction(async (tx) => {
    const c = await tx.category.create({ data: { ...categoryData(b), slug: b.slug || slugify(b.name), parentId: b.parentId ?? null } });
    await audit(req, 'category.create', 'category', c.id, null, c, tx);
    return c;
  });
  res.status(201).json(created);
}));

r.patch('/categories/:id', perm('catalogue.manage'), validate(categorySchema.partial().extend({ name: z.string().trim().min(2).max(80).optional() })), asyncHandler(async (req, res) => {
  const before = await prisma.category.findUnique({ where: { id: String(req.params.id) } });
  if (!before) throw notFound('Category');
  const b = req.body as Partial<z.infer<typeof categorySchema>>;
  if (b.parentId) {
    const tree = await CategoryTree.load();
    if (tree.descendantIds(before.id).includes(b.parentId)) throw unprocessable('A category cannot be moved under itself.');
  }
  const updated = await prisma.$transaction(async (tx) => {
    const c = await tx.category.update({
      where: { id: before.id },
      data: {
        ...(b.name ? { name: b.name } : {}),
        ...(b.slug ? { slug: b.slug } : {}),
        ...(b.parentId !== undefined ? { parentId: b.parentId } : {}),
        ...(b.tagline !== undefined ? { tagline: b.tagline } : {}),
        ...(b.image !== undefined ? { imageUrl: b.image } : {}),
        ...(b.icon !== undefined ? { icon: b.icon } : {}),
        ...(b.sortOrder != null ? { sortOrder: b.sortOrder } : {}),
        ...(b.active != null ? { active: b.active } : {}),
      },
    });
    await audit(req, 'category.update', 'category', c.id, before, c, tx);
    return c;
  });
  res.json(updated);
}));

r.delete('/categories/:id', perm('catalogue.manage'), asyncHandler(async (req, res) => {
  const c = await prisma.category.findUnique({ where: { id: String(req.params.id) }, include: { _count: { select: { children: true, products: true } } } });
  if (!c) throw notFound('Category');
  if (c._count.children || c._count.products) throw conflict('Move its products and subcategories first, or switch the category off instead.');
  await prisma.$transaction(async (tx) => {
    await tx.category.delete({ where: { id: c.id } });
    await audit(req, 'category.delete', 'category', c.id, c, null, tx);
  });
  res.status(204).end();
}));

// ───────────────────────────── brands

r.get('/brands', perm('catalogue.manage', 'products.read'), asyncHandler(async (_req, res) => {
  const rows = await prisma.brand.findMany({ include: { vendor: { select: { slug: true, businessName: true } }, _count: { select: { products: true } } }, orderBy: { name: 'asc' } });
  res.json({ items: rows.map((b) => ({ id: b.id, slug: b.slug, name: b.name, logo: b.logoUrl, status: b.status, vendor: b.vendor ? { id: b.vendor.slug, name: b.vendor.businessName } : null, productCount: b._count.products, createdAt: b.createdAt })) });
}));

const brandSchema = z.object({
  name: z.string().trim().min(1, 'Required.').max(80),
  logo: z.string().trim().max(500).nullable().optional(),
  status: z.enum(['APPROVED', 'PENDING', 'REJECTED']).optional(),
});

r.post('/brands', perm('catalogue.manage'), validate(brandSchema), asyncHandler(async (req, res) => {
  const b = await prisma.$transaction(async (tx) => {
    const created = await tx.brand.create({ data: { name: req.body.name, slug: slugify(req.body.name), logoUrl: req.body.logo ?? null, status: req.body.status ?? 'APPROVED' } });
    await audit(req, 'brand.create', 'brand', created.id, null, created, tx);
    return created;
  });
  res.status(201).json(b);
}));

r.patch('/brands/:id', perm('catalogue.manage'), validate(brandSchema.partial()), asyncHandler(async (req, res) => {
  const before = await prisma.brand.findUnique({ where: { id: String(req.params.id) } });
  if (!before) throw notFound('Brand');
  const b = await prisma.$transaction(async (tx) => {
    const updated = await tx.brand.update({
      where: { id: before.id },
      data: { ...(req.body.name ? { name: req.body.name } : {}), ...(req.body.logo !== undefined ? { logoUrl: req.body.logo } : {}), ...(req.body.status ? { status: req.body.status } : {}) },
    });
    await audit(req, 'brand.update', 'brand', updated.id, before, updated, tx);
    return updated;
  });
  res.json(b);
}));

r.delete('/brands/:id', perm('catalogue.manage'), asyncHandler(async (req, res) => {
  const b = await prisma.brand.findUnique({ where: { id: String(req.params.id) }, include: { _count: { select: { products: true } } } });
  if (!b) throw notFound('Brand');
  if (b._count.products) throw conflict('This brand is used by products. Reject it instead.');
  await prisma.$transaction(async (tx) => {
    await tx.brand.delete({ where: { id: b.id } });
    await audit(req, 'brand.delete', 'brand', b.id, b, null, tx);
  });
  res.status(204).end();
}));

// ───────────────────────────── products (moderation)

const productListSchema = z.object({
  status: z.enum(['DRAFT', 'PENDING_REVIEW', 'PUBLISHED', 'REJECTED', 'ARCHIVED']).optional(),
  vendor: z.string().max(100).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

r.get('/products', perm('products.read'), validate(productListSchema, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof productListSchema>;
  const where: Prisma.ProductWhereInput = {
    ...(q.status ? { status: q.status } : { status: { not: 'DRAFT' } }),
    ...(q.vendor ? { vendor: { slug: q.vendor } } : {}),
    ...(q.q ? { OR: [{ name: { contains: q.q, mode: 'insensitive' } }, { sku: { contains: q.q, mode: 'insensitive' } }, { vendor: { businessName: { contains: q.q, mode: 'insensitive' } } }] } : {}),
  };
  const ctx = await productViewContext();
  const [total, rows, counts] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({ where, include: { ...vendorProductInclude, vendor: { select: { slug: true, businessName: true, status: true } } }, orderBy: { updatedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.product.groupBy({ by: ['status'], _count: true }),
  ]);
  res.json({
    ...pageOf(rows.map((p) => ({ ...vendorProductView(p, ctx.tree, ctx.rates, ctx.defaultRate), vendor: { id: p.vendor.slug, name: p.vendor.businessName, status: p.vendor.status } })), total, q.page, q.pageSize),
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
  });
}));

const moderateSchema = z.object({
  action: z.enum(['approve', 'reject', 'archive', 'restore', 'feature', 'unfeature']),
  reason: z.string().trim().max(500).optional(),
});

r.patch('/products/:id', perm('products.moderate'), validate(moderateSchema), asyncHandler(async (req, res) => {
  const p = await prisma.product.findFirst({ where: /^[0-9a-f-]{36}$/i.test(String(req.params.id)) ? { id: String(req.params.id) } : { slug: String(req.params.id) } });
  if (!p) throw notFound('Product');
  const { action, reason } = req.body as z.infer<typeof moderateSchema>;
  if (action === 'reject' && !reason) throw unprocessable('Give a reason. The vendor sees it.', { fields: { reason: 'Required.' } });
  const data: Prisma.ProductUpdateInput = {
    approve: { status: 'PUBLISHED' as const, statusReason: null, publishedAt: p.publishedAt ?? new Date() },
    reject: { status: 'REJECTED' as const, statusReason: reason },
    archive: { status: 'ARCHIVED' as const, statusReason: reason ?? null },
    restore: { status: 'PENDING_REVIEW' as const, statusReason: null },
    feature: { featured: true },
    unfeature: { featured: false },
  }[action];
  if (action === 'approve' && !['PENDING_REVIEW', 'REJECTED'].includes(p.status)) throw conflict('Only products waiting for review can be approved.');
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.product.update({ where: { id: p.id }, data });
    await audit(req, `product.${action}`, 'product', p.id, { status: p.status, featured: p.featured, statusReason: p.statusReason }, { status: u.status, featured: u.featured, statusReason: u.statusReason }, tx);
    return u;
  });
  res.json({ id: updated.slug, status: updated.status, featured: updated.featured });
}));
