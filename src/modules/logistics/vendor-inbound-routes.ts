import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors';
import { vendorFor } from '../commerce/common';
import { saDateTime } from '../../lib/datetime';
import { ensureMartifyCode, renderLabelsPdf } from './codes';
import { nextReference } from './references';
import { inboundInclude, inboundView } from './warehouse-routes';

/** Vendor Central: send stock to a Martify warehouse and print the Martify barcode labels for it. */
export const vendorInboundRoutes = secureRouter('/vendor');
const r = vendorInboundRoutes;
const access = perm('vendor.products.write');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });

async function approvedVendor(req: Parameters<typeof vendorFor>[0]) {
  const v = await vendorFor(req);
  if (v.status !== 'APPROVED') throw forbidden('Your vendor account must be approved before you can send stock to a warehouse.');
  return v;
}

const body = z.object({
  warehouseId: z.string().uuid(),
  carrier: z.string().trim().max(80).optional(),
  expectedAt: saDateTime.optional(),
  notes: z.string().trim().max(500).optional(),
  items: z.array(z.object({ productId: z.string().uuid(), variantId: z.string().uuid().nullish(), quantity: z.number().int().min(1, 'At least 1.').max(100_000) })).min(1, 'Add at least one product.').max(100),
});

r.post('/inbound-shipments', access, validate(body), asyncHandler(async (req, res) => {
  const v = await approvedVendor(req);
  const b = req.body as z.infer<typeof body>;
  const wh = await prisma.warehouse.findFirst({ where: { id: b.warehouseId, active: true } });
  if (!wh) throw unprocessable('Choose a warehouse.', { fields: { warehouseId: 'Unknown warehouse.' } });
  const products = await prisma.product.findMany({ where: { id: { in: b.items.map((i) => i.productId) }, vendorId: v.id }, include: { variants: true } });
  if (products.length !== new Set(b.items.map((i) => i.productId)).size) throw notFound('Product');
  for (const i of b.items) {
    const p = products.find((x) => x.id === i.productId)!;
    if (p.fulfilment !== 'WAREHOUSE') throw unprocessable(`“${p.name}” is set to be sent by you, not stored in a Martify warehouse. Change its fulfilment first.`);
    if (i.variantId && !p.variants.some((x) => x.id === i.variantId)) throw unprocessable(`That option does not belong to “${p.name}”.`);
    if (!i.variantId && p.variants.length) throw unprocessable(`Choose the option for “${p.name}”.`);
  }
  const created = await prisma.$transaction(async (tx) => {
    const s = await tx.inboundShipment.create({
      data: { reference: await nextReference(tx, 'IBS'), vendorId: v.id, warehouseId: wh.id, carrier: b.carrier ?? null, expectedAt: b.expectedAt ?? null, notes: b.notes ?? null, createdById: req.user!.id, items: { create: b.items.map((i) => ({ productId: i.productId, variantId: i.variantId ?? null, expectedQty: i.quantity })) } },
      include: inboundInclude,
    });
    // Every product gets its Martify barcode now, so the labels can be printed before the goods are packed.
    for (const i of b.items) await ensureMartifyCode(tx, i.productId, i.variantId);
    return s;
  });
  res.status(201).json(inboundView(created));
}));

r.get('/inbound-shipments', access, validate(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }), 'query'), asyncHandler(async (req, res) => {
  const v = await vendorFor(req);
  const q = req.query as unknown as { page: number; pageSize: number };
  const where = { vendorId: v.id };
  const [total, rows] = await Promise.all([prisma.inboundShipment.count({ where }), prisma.inboundShipment.findMany({ where, include: inboundInclude, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map(inboundView), total, q.page, q.pageSize));
}));

async function ownShipment(req: Parameters<typeof vendorFor>[0], id: string) {
  const v = await vendorFor(req);
  const s = await prisma.inboundShipment.findFirst({ where: { id, vendorId: v.id }, include: inboundInclude });
  if (!s) throw notFound('Delivery');
  return s;
}

r.get('/inbound-shipments/:id', access, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  res.json(inboundView(await ownShipment(req, String(req.params.id))));
}));

r.post('/inbound-shipments/:id/cancel', access, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await ownShipment(req, String(req.params.id));
  const { count } = await prisma.inboundShipment.updateMany({ where: { id: s.id, status: 'SUBMITTED' }, data: { status: 'CANCELLED' } });
  if (count !== 1) throw conflict('Only a delivery the warehouse has not started receiving can be cancelled.');
  res.json(inboundView(await ownShipment(req, s.id)));
}));

/** One label per unit expected (or ?copies=N for each line), as a printable PDF. */
r.get('/inbound-shipments/:id/labels.pdf', access, validate(idParam, 'params'), validate(z.object({ copies: z.coerce.number().int().min(1).max(500).optional() }), 'query'), asyncHandler(async (req, res) => {
  const s = await ownShipment(req, String(req.params.id));
  const copies = (req.query as { copies?: number }).copies;
  const labels = [];
  for (const i of s.items) {
    const code = await prisma.$transaction((tx) => ensureMartifyCode(tx, i.productId, i.variantId));
    const detail = i.variant ? Object.values(i.variant.options as Record<string, string>).join(' / ') : undefined;
    for (let n = 0; n < (copies ?? i.expectedQty); n++) labels.push({ code, name: i.product.name, sku: i.variant?.sku ?? i.product.sku, detail });
  }
  res.type('application/pdf').setHeader('Content-Disposition', `inline; filename="${s.reference}-labels.pdf"`);
  res.send(renderLabelsPdf(labels.slice(0, 960)));
}));
