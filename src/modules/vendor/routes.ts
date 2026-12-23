import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { authLimiter } from '../../middleware/rate-limit';
import { documentUpload, imageUpload, verifyUploadedFiles } from '../../middleware/upload';
import { prisma } from '../../lib/prisma';
import { notFound, unprocessable } from '../../lib/errors';
import { normaliseMobile } from '../auth/service';
import { storage } from '../../services/storage';
import { asMulterFile, discardStaged, finalizeBody, finalizeProductImages, loadStaged, presign, presignBody } from '../uploads/staged';
import { getSettings } from '../../services/settings';
import { createSession } from '../auth/service';
import { userView } from '../auth/user-view';
import { shippingView, vendorProfileView } from './serializers';
import * as s from './schemas';
import * as svc from './service';
import { vendorSalesSummary } from '../commerce/reports';

// ───────────────────────────── public: apply to sell
export const applications = secureRouter('/vendor-applications');

/**
 * Multi-step vendor registration, submitted at the end as one multipart request:
 * field "data" holds the JSON form; files are named by document type (id, address, bank, cipc, vat, bbbee).
 */
/**
 * Direct upload of the application documents (needed on Vercel, where request bodies are limited to about 4.5 MB):
 * ask for signed upload addresses here, send each file straight to the bucket, then submit the form as JSON
 * { data: {...form}, uploads: { id: { uploadId, name }, ... } }. With the local disk, direct is false and the form is sent as before.
 */
applications.post('/uploads/presign', 'public', authLimiter, validate(presignBody), asyncHandler(async (req, res) => {
  if (!storage.directUploads) return void res.json({ direct: false, items: [] });
  res.json({ direct: true, items: await presign('application-document', 'anon', req.body.files) });
}));

applications.post(
  '',
  'public',
  authLimiter,
  documentUpload.fields(s.DOC_TYPES.map((name) => ({ name, maxCount: 1 }))),
  verifyUploadedFiles,
  asyncHandler(async (req, res) => {
    let raw: unknown;
    try {
      // Multipart: "data" is a JSON string. Direct upload: the body is JSON and "data" is the form itself.
      raw = typeof req.body?.data === 'string' ? JSON.parse(req.body.data) : (req.body?.data ?? {});
    } catch {
      throw unprocessable('The application form could not be read.');
    }
    const parsed = s.applicationSchema.safeParse(raw);
    if (!parsed.success) {
      const fields: Record<string, string> = {};
      for (const i of parsed.error.issues) fields[i.path.join('.')] ??= i.message;
      throw unprocessable('Please check the highlighted fields.', { fields });
    }
    const files: Record<string, Express.Multer.File> = Object.fromEntries(Object.entries((req.files ?? {}) as Record<string, Express.Multer.File[]>).map(([k, v]) => [k, v[0]]));
    // Files that went straight to the bucket: read them back, check them, and use them like uploaded files.
    const staged = (req.body?.uploads ?? {}) as Record<string, { uploadId?: string; name?: string }>;
    const stagedIds: string[] = [];
    for (const type of s.DOC_TYPES) {
      const u = staged[type];
      if (!files[type] && u?.uploadId) {
        files[type] = asMulterFile(await loadStaged('application-document', 'anon', String(u.uploadId), String(u.name ?? type)));
        stagedIds.push(String(u.uploadId));
      }
    }
    const { vendor, userId } = await svc.submitApplication(parsed.data, files, req);
    await Promise.all(stagedIds.map(discardStaged));
    const session = req.user ? null : await createSession(userId, req);
    res.status(201).json({
      applicationId: vendor.applicationRef,
      submittedAt: vendor.submittedAt,
      storeName: vendor.businessName,
      legalName: vendor.registeredName,
      status: 'Pending review',
      ...(session ?? {}),
      user: await userView(userId),
    });
  }),
);

// ───────────────────────────── vendor portal (own business only)
const r = secureRouter('/vendor');
const portal = perm('vendor.portal');
const write = perm('vendor.products.write');

/** Checked before the body is validated, so a pending vendor gets a clear "not approved yet" answer. */
const approvedOnly = asyncHandler(async (req, _res, next) => {
  await svc.approvedVendor(req);
  next();
});

r.get('/me', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  res.json(vendorProfileView(await svc.getVendorProfile(v.id)));
}));

r.put('/profile', portal, validate(s.profileSchema), asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  const b = req.body as z.infer<typeof s.profileSchema>;
  const cat = b.category ? await prisma.category.findUnique({ where: { slug: b.category } }) : null;
  await prisma.vendor.update({
    where: { id: v.id },
    data: {
      businessName: b.storeName,
      registeredName: b.legalName,
      entityType: b.entityType,
      registrationNumber: b.registrationNo || null,
      ownerName: b.ownerName,
      contactPerson: b.contactName,
      email: b.email,
      mobile: normaliseMobile(b.phone)!,
      addressLine1: b.addressLine1,
      addressLine2: b.addressLine2 || null,
      suburb: b.suburb || null,
      city: b.city,
      province: b.province,
      postalCode: b.postalCode,
      vatRegistered: b.vatRegistered,
      vatNumber: b.vatRegistered ? b.vatNo : null,
      mainCategoryId: cat?.id ?? null,
      tagline: b.tagline ?? v.tagline,
      about: b.about ?? v.about,
    },
  });
  res.json(vendorProfileView(await svc.getVendorProfile(v.id)));
}));

r.put('/bank', portal, validate(s.bankSchema), asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  await svc.updateBank(v, req.body, req);
  res.json({ profile: vendorProfileView(await svc.getVendorProfile(v.id)), bankChanged: true });
}));

/** Signed addresses for sending documents straight to the bucket (direct is false with the local disk: upload as before). */
r.post('/uploads/documents/presign', portal, validate(presignBody), asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  if (!storage.directUploads) return void res.json({ direct: false, items: [] });
  res.json({ direct: true, items: await presign('vendor-document', v.id, req.body.files) });
}));

/** One document: a multipart "file", or { type, uploadId, name } after a direct upload. */
r.post('/documents', portal, documentUpload.single('file'), verifyUploadedFiles, validate(z.object({ type: z.enum(s.DOC_TYPES), uploadId: z.string().max(200).optional(), name: z.string().max(200).optional() })), asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  let file: Express.Multer.File | undefined = req.file;
  if (!file && req.body.uploadId) file = asMulterFile(await loadStaged('vendor-document', v.id, req.body.uploadId, req.body.name ?? 'document'));
  if (!file) throw unprocessable('Choose a file.');
  await svc.storeDocument(v.id, req.body.type, file);
  if (req.body.uploadId && !req.file) await discardStaged(req.body.uploadId);
  res.status(201).json(vendorProfileView(await svc.getVendorProfile(v.id)));
}));

r.get('/documents/:id/file', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  const doc = await prisma.vendorDocument.findFirst({ where: { id: String(req.params.id), vendorId: v.id } });
  if (!doc) throw notFound('Document');
  res.type(doc.mimeType).setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.originalName)}"`);
  res.send(await storage.get(doc.storageKey));
}));

r.get('/dashboard', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  const products = await svc.listVendorProducts(v.id);
  const live = products.filter((p) => p.status === 'Published');
  const sales = await vendorSalesSummary(v.id);
  res.json({
    profile: { storeName: v.businessName, status: v.status, rating: sales.rating, reviewCount: sales.reviewCount },
    products: {
      total: products.length,
      published: live.length,
      pending: products.filter((p) => p.status === 'Pending review').length,
      drafts: products.filter((p) => p.status === 'Draft').length,
      rejected: products.filter((p) => p.status === 'Rejected').length,
    },
    lowStock: live.filter((p) => p.lowStock),
    gross30: sales.gross30,
    orders30: sales.orders30,
    toProcess: sales.toProcess,
    // Wallet figures (available and pending payouts) arrive with Module 4.
    available: 0,
    pending: 0,
    dailySales: sales.dailySales,
    unansweredReviews: 0,
    returnsToReview: 0,
  });
}));

r.get('/products', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  res.json({ items: await svc.listVendorProducts(v.id) });
}));

r.get('/products/:id', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  res.json(await svc.viewProduct(await svc.findOwnProduct(v.id, String(req.params.id))));
}));

r.post('/products', write, approvedOnly, validate(s.productSchema), asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  res.status(201).json(await svc.viewProduct(await svc.saveProduct(v, req.body)));
}));

r.put('/products/:id', write, approvedOnly, validate(s.productSchema), asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  res.json(await svc.viewProduct(await svc.saveProduct(v, req.body, String(req.params.id))));
}));

r.patch('/products/:id/stock', write, validate(s.stockSchema), asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  res.json(await svc.viewProduct(await svc.adjustStock(v, String(req.params.id), req.body.delta)));
}));

const settingsSchema = z.object({
  fulfilment: z.enum(['vendor', 'warehouse']).optional(),
  lowStockAt: z.coerce.number().int().min(0).max(100000).optional(),
});

r.patch('/products/:id/settings', write, validate(settingsSchema), asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  const p = await svc.findOwnProduct(v.id, String(req.params.id));
  const b = req.body as z.infer<typeof settingsSchema>;
  await prisma.product.update({
    where: { id: p.id },
    data: {
      ...(b.fulfilment ? { fulfilment: b.fulfilment === 'warehouse' ? ('WAREHOUSE' as const) : ('VENDOR' as const) } : {}),
      ...(b.lowStockAt != null ? { lowStockAt: b.lowStockAt } : {}),
    },
  });
  res.json(await svc.viewProduct(await svc.findOwnProduct(v.id, p.id)));
}));

r.delete('/products/:id', write, asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  const p = await svc.findOwnProduct(v.id, String(req.params.id));
  await prisma.product.update({ where: { id: p.id }, data: { status: 'ARCHIVED' } });
  res.status(204).end();
}));

/** Product photo upload. Returns public URLs to include in the product's images. */
r.post('/uploads/images', write, imageUpload.array('files', 8), verifyUploadedFiles, asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  const files = (req.files ?? []) as Express.Multer.File[];
  if (!files.length) throw unprocessable('Choose at least one photo.');
  const stored = await Promise.all(files.map((f) => storage.put('public', `product-images/${v.id}`, f.originalname, f.buffer, f.mimetype)));
  res.status(201).json({ items: stored.map((x) => ({ url: x.url, key: x.key, size: x.size })) });
}));

/** Signed addresses for sending product photos straight to the bucket (direct is false with the local disk). */
r.post('/uploads/images/presign', write, validate(presignBody), asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  if (!storage.directUploads) return void res.json({ direct: false, items: [] });
  res.json({ direct: true, items: await presign('product-image', v.id, req.body.files) });
}));

/** After the photos reached the bucket: they are checked, stored publicly and their addresses returned (same answer as /uploads/images). */
r.post('/uploads/images/finalize', write, validate(finalizeBody), asyncHandler(async (req, res) => {
  const v = await svc.approvedVendor(req);
  res.status(201).json({ items: await finalizeProductImages(v.id, req.body.uploads) });
}));

r.get('/inventory', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  const items = (await svc.listVendorProducts(v.id)).filter((p) => p.status !== 'Draft');
  res.json({ items });
}));

r.get('/shipping-preferences', portal, asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  const pref = await prisma.vendorShippingPreference.upsert({ where: { vendorId: v.id }, update: {}, create: { vendorId: v.id } });
  res.json(shippingView(pref));
}));

r.put('/shipping-preferences', portal, validate(s.shippingSchema), asyncHandler(async (req, res) => {
  const v = await svc.currentVendor(req);
  const b = req.body as z.infer<typeof s.shippingSchema>;
  const data = {
    ...(b.defaultFulfilment ? { defaultFulfilment: b.defaultFulfilment === 'warehouse' ? ('WAREHOUSE' as const) : ('VENDOR' as const) } : {}),
    homeDeliveryEnabled: b.homeDeliveryEnabled,
    retailPointEnabled: b.retailPointEnabled,
    handlingDays: b.handlingDays,
    dispatchCutoff: b.dispatchCutoff,
    collectionWindow: b.collectionWindow,
    packagingNotes: b.packagingNotes || null,
    closedDates: b.closedDates,
  };
  const pref = await prisma.vendorShippingPreference.upsert({ where: { vendorId: v.id }, update: data, create: { vendorId: v.id, ...data } });
  res.json(shippingView(pref));
}));

/** Warehouses a vendor can send stock to. `id` is the warehouse code, `uuid` is what inbound shipments use. */
r.get('/warehouses', portal, asyncHandler(async (_req, res) => {
  const rows = await prisma.warehouse.findMany({ include: { province: true }, orderBy: { code: 'asc' } });
  res.json({ items: rows.map((w) => ({ id: w.code, uuid: w.id, code: w.code, name: w.name, city: w.city, province: w.province.name, address: w.address, active: w.active })) });
}));

/** Rate card and fees a vendor sees when pricing a product (read from settings). */
r.get('/rate-card', portal, asyncHandler(async (_req, res) => {
  res.json(
    await getSettings([
      'commission.category_rates', 'commission.default_rate', 'warehouse.handling_fee_small', 'warehouse.handling_fee_medium',
      'warehouse.handling_fee_large', 'warehouse.storage_free_days', 'warehouse.storage_fee_per_item_week', 'payout.minimum',
      'payout.clearance_days', 'payout.frequency', 'retail_point.max_parcel_kg', 'returns.change_of_mind_days', 'returns.faulty_months',
      'catalogue.product_approval_required',
    ]),
  );
}));

export default r;
