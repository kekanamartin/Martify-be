import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { audit } from '../../services/audit';
import { storage } from '../../services/storage';
import { email, templates } from '../../services/email';
import { vendorProfileView } from '../vendor/serializers';
import { vendorFullInclude } from '../vendor/service';
import { adminRouter as r } from './router';

const listSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED']).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

async function loadVendor(id: string) {
  const v = await prisma.vendor.findFirst({
    where: /^[0-9a-f-]{36}$/i.test(id) ? { id } : { slug: id },
    include: { ...vendorFullInclude, owner: { select: { id: true, email: true, firstName: true, lastName: true, lastLoginAt: true } }, _count: { select: { products: true } } },
  });
  if (!v) throw notFound('Vendor');
  return v;
}

function adminVendorView(v: Awaited<ReturnType<typeof loadVendor>>) {
  return { ...vendorProfileView(v), owner: v.owner, productCount: v._count.products };
}

r.get('/vendors', perm('vendors.read'), validate(listSchema, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof listSchema>;
  const where: Prisma.VendorWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.q ? { OR: [{ businessName: { contains: q.q, mode: 'insensitive' } }, { registeredName: { contains: q.q, mode: 'insensitive' } }, { email: { contains: q.q, mode: 'insensitive' } }, { applicationRef: { contains: q.q, mode: 'insensitive' } }] } : {}),
  };
  const [total, rows, counts] = await Promise.all([
    prisma.vendor.count({ where }),
    prisma.vendor.findMany({
      where,
      include: { ...vendorFullInclude, owner: { select: { id: true, email: true, firstName: true, lastName: true, lastLoginAt: true } }, _count: { select: { products: true } } },
      orderBy: [{ submittedAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.vendor.groupBy({ by: ['status'], _count: true }),
  ]);
  res.json({ ...pageOf(rows.map(adminVendorView), total, q.page, q.pageSize), counts: Object.fromEntries(counts.map((c) => [c.status, c._count])) });
}));

r.get('/vendors/:id', perm('vendors.read'), asyncHandler(async (req, res) => {
  res.json(adminVendorView(await loadVendor(String(req.params.id))));
}));

const decisionSchema = z.object({ reason: z.string().trim().max(500).optional() });

/** Approve, reject, suspend or reinstate. Each change is audited with before/after status. */
async function setStatus(id: string, next: 'APPROVED' | 'REJECTED' | 'SUSPENDED', reason: string | undefined, req: Parameters<typeof audit>[0]) {
  const v = await loadVendor(id);
  const allowed: Record<string, string[]> = {
    APPROVED: ['PENDING', 'REJECTED', 'SUSPENDED'],
    REJECTED: ['PENDING'],
    SUSPENDED: ['APPROVED'],
  };
  if (!allowed[next].includes(v.status)) throw conflict(`A ${v.status.toLowerCase()} vendor cannot be moved to ${next.toLowerCase()}.`);
  if ((next === 'REJECTED' || next === 'SUSPENDED') && !reason) throw unprocessable('Give a reason. The vendor sees it.', { fields: { reason: 'Required.' } });
  await prisma.$transaction(async (tx) => {
    await tx.vendor.update({ where: { id: v.id }, data: { status: next, statusReason: reason ?? null, reviewedAt: new Date(), reviewedById: req!.user!.id } });
    await audit(req, `vendor.${next === 'APPROVED' ? 'approve' : next === 'REJECTED' ? 'reject' : 'suspend'}`, 'vendor', v.id, { status: v.status, statusReason: v.statusReason }, { status: next, statusReason: reason ?? null }, tx);
  });
  const t = next === 'APPROVED' ? templates.vendorApproved(v.contactPerson) : templates.vendorRejected(v.contactPerson, reason ?? '');
  if (next !== 'SUSPENDED') await email.send({ to: v.email, ...t });
  return adminVendorView(await loadVendor(v.id));
}

r.post('/vendors/:id/approve', perm('vendors.review'), validate(decisionSchema), asyncHandler(async (req, res) => {
  res.json(await setStatus(String(req.params.id), 'APPROVED', req.body.reason, req));
}));

r.post('/vendors/:id/reject', perm('vendors.review'), validate(decisionSchema), asyncHandler(async (req, res) => {
  res.json(await setStatus(String(req.params.id), 'REJECTED', req.body.reason, req));
}));

r.post('/vendors/:id/suspend', perm('vendors.review'), validate(decisionSchema), asyncHandler(async (req, res) => {
  res.json(await setStatus(String(req.params.id), 'SUSPENDED', req.body.reason, req));
}));

r.patch('/vendors/:id/featured', perm('vendors.review'), validate(z.object({ featured: z.boolean() })), asyncHandler(async (req, res) => {
  const v = await loadVendor(String(req.params.id));
  await prisma.$transaction(async (tx) => {
    await tx.vendor.update({ where: { id: v.id }, data: { featured: req.body.featured } });
    await audit(req, 'vendor.feature', 'vendor', v.id, { featured: v.featured }, { featured: req.body.featured }, tx);
  });
  res.json(adminVendorView(await loadVendor(v.id)));
}));

/** Finance marks the bank account verified after checking the bank confirmation letter. */
r.patch('/vendors/:id/bank-verification', perm('vendors.bank.verify'), validate(z.object({ verified: z.boolean() })), asyncHandler(async (req, res) => {
  const v = await loadVendor(String(req.params.id));
  if (!v.bankAccount) throw unprocessable('This vendor has no bank account on file.');
  await prisma.$transaction(async (tx) => {
    await tx.vendorBankAccount.update({
      where: { vendorId: v.id },
      data: { verified: req.body.verified, verifiedAt: req.body.verified ? new Date() : null, verifiedById: req.body.verified ? req.user!.id : null },
    });
    await audit(req, req.body.verified ? 'vendor.bank.verify' : 'vendor.bank.unverify', 'vendor', v.id, { verified: v.bankAccount!.verified }, { verified: req.body.verified }, tx);
  });
  res.json(adminVendorView(await loadVendor(v.id)));
}));

r.patch('/vendors/:id/documents/:docId', perm('vendors.review'), validate(z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED']), note: z.string().trim().max(300).optional() })), asyncHandler(async (req, res) => {
  const v = await loadVendor(String(req.params.id));
  const doc = v.documents.find((d) => d.id === req.params.docId);
  if (!doc) throw notFound('Document');
  await prisma.$transaction(async (tx) => {
    await tx.vendorDocument.update({ where: { id: doc.id }, data: { status: req.body.status, note: req.body.note ?? null, reviewedAt: new Date() } });
    await audit(req, 'vendor.document.review', 'vendor_document', doc.id, { status: doc.status, note: doc.note }, { status: req.body.status, note: req.body.note ?? null }, tx);
  });
  res.json(adminVendorView(await loadVendor(v.id)));
}));

r.get('/vendors/:id/documents/:docId/file', perm('vendors.documents.read'), asyncHandler(async (req, res) => {
  const v = await loadVendor(String(req.params.id));
  const doc = v.documents.find((d) => d.id === req.params.docId);
  if (!doc) throw notFound('Document');
  await audit(req, 'vendor.document.download', 'vendor_document', doc.id);
  res.type(doc.mimeType).setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.originalName)}"`);
  res.send(await storage.get(doc.storageKey));
}));
