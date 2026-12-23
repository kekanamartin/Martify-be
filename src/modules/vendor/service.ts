import type { Prisma, Vendor } from '@prisma/client';
import type { Request } from 'express';
import type { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { encrypt } from '../../lib/crypto';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors';
import { slugify, uniqueSlug } from '../../lib/slug';
import { storage, keyFromPublicUrl, normalisePublicUrl } from '../../services/storage';
import { email, templates } from '../../services/email';
import { getSettings } from '../../services/settings';
import { audit } from '../../services/audit';
import { CategoryTree } from '../catalogue/category-tree';
import { assignRole, hashPassword, normaliseMobile } from '../auth/service';
import { vendorProductInclude, vendorProductView } from './serializers';
import type { applicationSchema, productSchema } from './schemas';

export const vendorFullInclude = { bankAccount: true, documents: true, shipping: true, mainCategory: true } as const;

/** The vendor owned by the signed-in user. Vendors only ever reach their own record through this. */
export async function currentVendor(req: Request): Promise<Vendor> {
  const v = await prisma.vendor.findFirst({ where: { ownerUserId: req.user!.id } });
  if (!v) throw forbidden('This account is not linked to a vendor. Apply to sell on Martify first.');
  return v;
}

/** Only approved vendors may add or change products. */
export async function approvedVendor(req: Request) {
  const v = await currentVendor(req);
  if (v.status !== 'APPROVED') {
    throw forbidden(
      v.status === 'PENDING'
        ? 'Your store is waiting for Martify approval. You can add products once it is approved.'
        : 'Your store is not active. Contact sellers@martify.co.za.',
    );
  }
  return v;
}

async function nextApplicationRef(tx: Prisma.TransactionClient) {
  const year = new Date().getFullYear();
  const count = await tx.vendor.count({ where: { applicationRef: { startsWith: `VND-${year}-` } } });
  return `VND-${year}-${String(count + 1).padStart(5, '0')}`;
}

type Application = z.infer<typeof applicationSchema>;

export async function storeDocument(vendorId: string, type: string, file: Express.Multer.File, tx: Prisma.TransactionClient | typeof prisma = prisma) {
  const stored = await storage.put('private', `vendor-documents/${vendorId}`, file.originalname, file.buffer, file.mimetype);
  return tx.vendorDocument.create({
    data: { vendorId, type, storageKey: stored.key, originalName: file.originalname.slice(0, 200), mimeType: file.mimetype, sizeBytes: file.size },
  });
}

/** ID, proof of address and bank letter always; CIPC for companies; VAT certificate when VAT registered. */
export function requiredDocTypes(app: { entityType?: string; vatRegistered?: boolean }) {
  return ['id', 'address', 'bank', ...(app.entityType === 'company' ? ['cipc'] : []), ...(app.vatRegistered ? ['vat'] : [])];
}

/**
 * Creates the vendor application: the user account (or links the signed-in one),
 * the vendor in Pending state, the encrypted bank account and the documents.
 */
export async function submitApplication(app: Application, files: Record<string, Express.Multer.File>, req: Request) {
  const missing = requiredDocTypes(app).filter((t) => !files[t]);
  if (missing.length) {
    throw unprocessable('Please upload the required documents.', { fields: Object.fromEntries(missing.map((m) => [m, 'Please upload this document.'])) });
  }

  let userId = req.user?.id;
  if (userId && (await prisma.vendor.findFirst({ where: { ownerUserId: userId } }))) throw conflict('This account already has a vendor application.');
  if (!userId) {
    if (!app.password) throw unprocessable('Choose a password for your seller account.', { fields: { password: 'Required.' } });
    if (await prisma.user.findUnique({ where: { email: app.email } })) throw conflict('An account with this email already exists. Sign in first, then apply.');
    const mobile = normaliseMobile(app.phone);
    if (mobile && (await prisma.user.findUnique({ where: { mobile } }))) {
      throw conflict('This mobile number is already linked to an account. Sign in first, then apply.');
    }
  }

  const tree = await CategoryTree.load();
  const mainCategory = app.category ? tree.bySlug.get(app.category) : undefined;
  const [first, ...rest] = app.contactName.trim().split(/\s+/);
  const passwordHash = app.password ? await hashPassword(app.password) : null;

  const vendor = await prisma.$transaction(async (tx) => {
    if (!userId) {
      const u = await tx.user.create({
        data: {
          email: app.email,
          mobile: normaliseMobile(app.phone),
          firstName: first,
          lastName: rest.join(' ') || '-',
          passwordHash: passwordHash!,
          termsAcceptedAt: new Date(),
          lastLoginAt: new Date(),
        },
      });
      userId = u.id;
    }
    await assignRole(userId, 'VENDOR', tx as typeof prisma);
    const baseSlug = slugify(app.storeName);
    const v = await tx.vendor.create({
      data: {
        applicationRef: await nextApplicationRef(tx),
        slug: (await tx.vendor.findUnique({ where: { slug: baseSlug } })) ? uniqueSlug(app.storeName) : baseSlug,
        businessName: app.storeName,
        registeredName: app.legalName,
        entityType: app.entityType,
        registrationNumber: app.registrationNo || null,
        ownerName: app.ownerName,
        contactPerson: app.contactName,
        email: app.email,
        mobile: normaliseMobile(app.phone)!,
        addressLine1: app.addressLine1,
        addressLine2: app.addressLine2 || null,
        suburb: app.suburb || null,
        city: app.city,
        province: app.province,
        postalCode: app.postalCode,
        vatRegistered: app.vatRegistered,
        vatNumber: app.vatRegistered ? app.vatNo : null,
        mainCategoryId: mainCategory?.id,
        ownerUserId: userId,
        bankAccount: {
          create: {
            bankName: app.bankName,
            accountHolder: app.accountHolder,
            accountType: app.accountType,
            accountNumberEncrypted: encrypt(app.accountNo),
            accountLast4: app.accountNo.slice(-4),
            branchCode: app.branchCode,
          },
        },
        shipping: { create: {} },
      },
    });
    for (const [type, file] of Object.entries(files)) await storeDocument(v.id, type, file, tx);
    return v;
  });

  await email.send({ to: vendor.email, ...templates.vendorReceived(app.contactName, vendor.applicationRef) });
  return { vendor, userId: userId! };
}

export async function getVendorProfile(vendorId: string) {
  return prisma.vendor.findUniqueOrThrow({ where: { id: vendorId }, include: vendorFullInclude });
}

export async function updateBank(
  vendor: Vendor,
  data: { bankName: string; accountHolder: string; accountType: string; accountNo: string; branchCode: string },
  req: Request,
) {
  const before = await prisma.vendorBankAccount.findUnique({ where: { vendorId: vendor.id } });
  const next = {
    bankName: data.bankName,
    accountHolder: data.accountHolder,
    accountType: data.accountType,
    accountNumberEncrypted: encrypt(data.accountNo),
    accountLast4: data.accountNo.slice(-4),
    branchCode: data.branchCode,
    // Any change to bank details needs a fresh check before payouts.
    verified: false,
    verifiedAt: null,
    verifiedById: null,
  };
  await prisma.$transaction(async (tx) => {
    await tx.vendorBankAccount.upsert({ where: { vendorId: vendor.id }, update: next, create: { vendorId: vendor.id, ...next } });
    await audit(
      req,
      'vendor.bank.update',
      'vendor',
      vendor.id,
      before && { bankName: before.bankName, accountLast4: before.accountLast4, branchCode: before.branchCode, verified: before.verified },
      { bankName: next.bankName, accountLast4: next.accountLast4, branchCode: next.branchCode, verified: false },
      tx,
    );
  });
}

// ─────────────────────────────────────────────── products

export async function productViewContext() {
  const tree = await CategoryTree.load();
  const s = await getSettings(['commission.category_rates', 'commission.default_rate']);
  return { tree, rates: (s['commission.category_rates'] ?? {}) as Record<string, number>, defaultRate: Number(s['commission.default_rate'] ?? 12) };
}

export async function listVendorProducts(vendorId: string) {
  const ctx = await productViewContext();
  const rows = await prisma.product.findMany({
    where: { vendorId, status: { not: 'ARCHIVED' } },
    include: vendorProductInclude,
    orderBy: { updatedAt: 'desc' },
  });
  return rows.map((p) => vendorProductView(p, ctx.tree, ctx.rates, ctx.defaultRate));
}

/** A product of this vendor; another vendor's product is reported as not found. */
export async function findOwnProduct(vendorId: string, idOrSlug: string) {
  const isUuid = /^[0-9a-f-]{36}$/i.test(idOrSlug);
  const p = await prisma.product.findFirst({ where: { vendorId, ...(isUuid ? { id: idOrSlug } : { slug: idOrSlug }) }, include: vendorProductInclude });
  if (!p) throw notFound('Product');
  return p;
}

export async function viewProduct(p: Awaited<ReturnType<typeof findOwnProduct>>) {
  const ctx = await productViewContext();
  return vendorProductView(p, ctx.tree, ctx.rates, ctx.defaultRate);
}

type ProductInput = z.infer<typeof productSchema>;

/** Images must be files we stored (or the bundled sample photos). */
function checkImages(urls: string[]) {
  const ok = (u: string) => keyFromPublicUrl(u) !== null || /^\/images\/[\w.-]+$/.test(u);
  if (urls.some((u) => !ok(u))) throw unprocessable('Upload photos with the photo button.', { fields: { images: 'Upload photos with the photo button.' } });
}

async function resolveBrand(name: string, vendorId: string, tx: Prisma.TransactionClient) {
  if (!name.trim()) return null;
  const existing = await tx.brand.findFirst({ where: { name: { equals: name.trim(), mode: 'insensitive' } } });
  if (existing) return existing.id;
  // New brands show on the product at once and wait for admin review before the brand list shows them.
  const b = await tx.brand.create({ data: { name: name.trim(), slug: uniqueSlug(name), status: 'PENDING', vendorId } });
  return b.id;
}

export async function saveProduct(vendor: Vendor, input: ProductInput, existingId?: string) {
  const tree = await CategoryTree.load();
  const top = tree.bySlug.get(input.categoryId);
  if (!top || !top.active) throw unprocessable('Choose a category.', { fields: { categoryId: 'Choose a category.' } });
  let category = top;
  if (input.subcategoryId) {
    const sub = tree.bySlug.get(input.subcategoryId);
    if (!sub || !tree.path(sub.id).some((c) => c.id === top.id)) {
      throw unprocessable('Choose a subcategory of the selected category.', { fields: { subcategoryId: 'Not part of this category.' } });
    }
    category = sub;
  }
  checkImages(input.images);
  const approvalRequired = Boolean((await getSettings(['catalogue.product_approval_required']))['catalogue.product_approval_required']);
  const existing = existingId ? await findOwnProduct(vendor.id, existingId) : null;
  if (existing?.status === 'ARCHIVED') throw conflict('This product is archived.');

  // Drafts stay drafts; submitting a new or rejected product sends it for review when
  // approval is required; edits to a live product stay live.
  let status = existing?.status ?? 'DRAFT';
  if (input.publish) status = existing?.status === 'PUBLISHED' || !approvalRequired ? 'PUBLISHED' : 'PENDING_REVIEW';
  else if (!existing || existing.status === 'REJECTED') status = 'DRAFT';

  const data = {
    name: input.name,
    description: input.description,
    highlights: input.highlights,
    specs: input.specs as Prisma.InputJsonValue,
    sku: input.sku,
    barcode: input.barcode || null,
    vatApplicable: input.vatApplicable,
    price: input.price,
    discountPrice: input.discountPrice ?? null,
    effectivePrice: input.discountPrice ?? input.price,
    stockQuantity: input.stockQuantity,
    lowStockAt: input.lowStockAt,
    fulfilment: input.fulfilment === 'warehouse' ? ('WAREHOUSE' as const) : ('VENDOR' as const),
    sizeBand: input.sizeBand.toUpperCase() as 'SMALL' | 'MEDIUM' | 'LARGE',
    weightKg: input.weightKg,
    lengthCm: input.lengthCm ?? null,
    widthCm: input.widthCm ?? null,
    heightCm: input.heightCm ?? null,
    returnEligible: input.returnEligible,
    status,
    statusReason: status === 'REJECTED' ? existing?.statusReason ?? null : null,
    publishedAt: status === 'PUBLISHED' ? existing?.publishedAt ?? new Date() : existing?.publishedAt ?? null,
    category: { connect: { id: category.id } },
  };

  const id = await prisma.$transaction(async (tx) => {
    const brandId = await resolveBrand(input.brand, vendor.id, tx);
    const brand = brandId ? { connect: { id: brandId } } : existing ? { disconnect: true } : undefined;
    const p = existing
      ? await tx.product.update({ where: { id: existing.id }, data: { ...data, brand } })
      : await tx.product.create({ data: { ...data, slug: uniqueSlug(input.name), vendor: { connect: { id: vendor.id } }, brand } });
    await tx.productImage.deleteMany({ where: { productId: p.id } });
    if (input.images.length) {
      await tx.productImage.createMany({
        data: input.images.map((url, i) => ({
          productId: p.id,
          // Saved with today's file-store address, whatever address the browser sent (see normalisePublicUrl).
          url: normalisePublicUrl(url),
          sortOrder: i,
          alt: input.name,
          storageKey: keyFromPublicUrl(url),
        })),
      });
    }
    // Variants: one row per combination of options (up to 3 option groups).
    await tx.productVariant.deleteMany({ where: { productId: p.id } });
    if (input.variants.length) {
      const combos = input.variants.reduce<Record<string, string>[]>((acc, g) => acc.flatMap((c) => g.options.map((o) => ({ ...c, [g.name]: o }))), [{}]);
      await tx.productVariant.createMany({
        data: combos.map((c) => ({
          productId: p.id,
          options: c,
          sku: `${input.sku}-${Object.values(c).map((x) => slugify(x).toUpperCase()).join('-')}`.slice(0, 80),
        })),
        skipDuplicates: true,
      });
    }
    return p.id;
  });
  return findOwnProduct(vendor.id, id);
}

export async function adjustStock(vendor: Vendor, productId: string, delta: number) {
  const p = await findOwnProduct(vendor.id, productId);
  if (p.stockQuantity + delta < 0) throw unprocessable('Stock at your premises cannot go below zero.');
  await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: { increment: delta } } });
  return findOwnProduct(vendor.id, p.id);
}
