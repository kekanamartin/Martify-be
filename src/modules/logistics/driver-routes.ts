import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, num, pageOf } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../lib/errors';
import { storage } from '../../services/storage';
import { goesToCustomer } from './shipments';
import { applyDriverEvent } from './provider-events';

/** Delivery partner (driver) API: their own tasks, status updates and proof of delivery. */
export const driverRoutes = secureRouter('/driver');
const r = driverRoutes;
const access = perm('delivery.portal');
const idParam = z.object({ id: z.string().uuid('Not a valid id.') });

async function me(userId: string) {
  const d = await prisma.deliveryPartner.findUnique({ where: { userId } });
  if (!d || !d.active) throw forbidden('This account is not set up as an active delivery partner.');
  return d;
}

const include = { vendorOrder: { select: { id: true, trackingNumber: true, subOrderNumber: true, status: true, weightKg: true, packedWeightKg: true, packageCount: true, order: { select: { orderNumber: true, shippingAddress: true, phone: true, deliveryMethod: true } } } } } satisfies Prisma.ShipmentInclude;
type Task = Prisma.ShipmentGetPayload<{ include: typeof include }>;

const view = (s: Task, detail = false) => {
  const a = (s.vendorOrder.order.shippingAddress ?? {}) as { recipient?: string; phone?: string; line1?: string; line2?: string; suburb?: string; city?: string; province?: string; postalCode?: string };
  const toCustomer = goesToCustomer(s);
  return {
    id: s.id, kind: s.kind, status: s.status, attempt: s.attempt, trackingNumber: s.vendorOrder.trackingNumber, from: s.fromLabel, to: s.toLabel, toCustomer,
    weightKg: num(s.vendorOrder.packedWeightKg ?? s.vendorOrder.weightKg), packages: s.vendorOrder.packageCount, failureReason: s.failureReason, createdAt: s.createdAt.toISOString(), deliveredAt: s.deliveredAt?.toISOString() ?? null,
    // The customer's name, phone and address are only shown for the leg that ends at their door.
    ...(detail && toCustomer ? { recipient: { name: a.recipient ?? null, phone: a.phone ?? s.vendorOrder.order.phone, address: [a.line1, a.line2, a.suburb, a.city, a.province, a.postalCode].filter(Boolean).join(', ') } } : {}),
    ...(detail ? { pod: s.podAt ? { name: s.podName, note: s.podNote, at: s.podAt.toISOString(), hasPhoto: !!s.podPhotoKey } : null } : {}),
  };
};

r.get('/tasks', access, validate(z.object({ view: z.enum(['active', 'done']).default('active'), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), 'query'), asyncHandler(async (req, res) => {
  const d = await me(req.user!.id);
  const q = req.query as unknown as { view: 'active' | 'done'; page: number; pageSize: number };
  const where: Prisma.ShipmentWhereInput = { driverId: d.id, status: q.view === 'active' ? { in: ['ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] } : { in: ['DELIVERED', 'ARRIVED', 'FAILED', 'CANCELLED'] } };
  const [total, rows] = await Promise.all([prisma.shipment.count({ where }), prisma.shipment.findMany({ where, include, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize })]);
  res.json(pageOf(rows.map((s) => view(s)), total, q.page, q.pageSize));
}));

async function ownTask(userId: string, id: string) {
  const d = await me(userId);
  const s = await prisma.shipment.findFirst({ where: { id, driverId: d.id }, include });
  if (!s) throw notFound('Task');
  return s;
}

r.get('/tasks/:id', access, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  res.json(view(await ownTask(req.user!.id, String(req.params.id)), true));
}));

/** The driver confirms they will do the task (internal note only; the status changes when they pick the parcel up). */
r.post('/tasks/:id/accept', access, validate(idParam, 'params'), asyncHandler(async (req, res) => {
  const s = await ownTask(req.user!.id, String(req.params.id));
  if (s.status !== 'ASSIGNED') throw conflict(`This task is ${s.status.toLowerCase()}.`);
  await prisma.shipmentEvent.create({ data: { vendorOrderId: s.vendorOrderId, shipmentId: s.id, type: 'DRIVER_ACCEPTED', message: 'Driver accepted the task.', source: 'DRIVER', visible: false, actorId: req.user!.id, actorRole: 'DRIVER' } });
  res.json(view(s, true));
}));

const steps = [
  ['pickup', 'ORDER_PIKEDUP'],
  ['start', 'ORDER_ONTHEWAY'],
] as const;
for (const [path, event] of steps) {
  r.post(`/tasks/:id/${path}`, access, validate(idParam, 'params'), asyncHandler(async (req, res) => {
    const s = await ownTask(req.user!.id, String(req.params.id));
    const out = await applyDriverEvent(s.id, event, {});
    if (out.outcome === 'ignored') throw conflict(out.detail);
    res.json(view(await ownTask(req.user!.id, s.id), true));
  }));
}

const completeBody = z.object({
  recipientName: z.string().trim().min(2, 'Enter who received the parcel.').max(80).optional(),
  note: z.string().trim().max(300).optional(),
  /** Photo of the parcel at the door (png or jpeg, base64, up to about 700 KB). */
  photo: z.string().max(950_000).optional(),
});

/** Proof of delivery: who received it, a note and an optional photo. Required for the leg that ends at the customer's door. */
r.post('/tasks/:id/complete', access, validate(idParam, 'params'), validate(completeBody), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof completeBody>;
  const s = await ownTask(req.user!.id, String(req.params.id));
  if (goesToCustomer(s) && !b.recipientName) throw unprocessable('Enter who received the parcel.', { fields: { recipientName: 'Required.' } });
  let photoKey: string | null = null;
  if (b.photo) {
    const m = /^(?:data:(image\/(?:png|jpeg));base64,)?([A-Za-z0-9+/=]+)$/.exec(b.photo.trim());
    if (!m) throw unprocessable('The photo must be a PNG or JPEG.', { fields: { photo: 'Invalid image.' } });
    const buf = Buffer.from(m[2], 'base64');
    const isPng = buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
    if (!isPng && !isJpg) throw unprocessable('The photo must be a PNG or JPEG.', { fields: { photo: 'Invalid image.' } });
    photoKey = (await storage.put('private', 'pod', isPng ? 'pod.png' : 'pod.jpg', buf, isPng ? 'image/png' : 'image/jpeg')).key;
  }
  const out = await applyDriverEvent(s.id, 'ORDER_COMPLETED', { pod: { name: b.recipientName ?? null, note: b.note ?? null, photoKey } });
  if (out.outcome === 'ignored') {
    if (photoKey) await storage.delete(photoKey).catch(() => undefined);
    throw conflict(out.detail);
  }
  res.json(view(await ownTask(req.user!.id, s.id), true));
}));

r.post('/tasks/:id/fail', access, validate(idParam, 'params'), validate(z.object({ reason: z.string().trim().min(3, 'Say why it failed.').max(300) })), asyncHandler(async (req, res) => {
  const s = await ownTask(req.user!.id, String(req.params.id));
  const out = await applyDriverEvent(s.id, 'ORDER_FAILED', { reason: req.body.reason });
  if (out.outcome === 'ignored') throw conflict(out.detail);
  res.json(view(await ownTask(req.user!.id, s.id), true));
}));

void AppError;
