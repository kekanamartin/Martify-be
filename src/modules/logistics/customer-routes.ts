import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { AppError, conflict, notFound } from '../../lib/errors';
import { customerFor } from '../commerce/common';
import { rpParcelFull, issueCode } from './retailpoint';
import { qrText } from './collection-code';
import { runAfter, type After } from './parcel';

/** Retail Point collection from the customer's side. The code itself is never shown again: a new one is sent instead. */
export const customerLogisticsRoutes = secureRouter('/account');
const self = perm('account.self');
const param = z.object({ trackingNumber: z.string().trim().min(5).max(40) });

async function own(userId: string, tracking: string) {
  const customer = await customerFor(userId);
  const p = await prisma.retailPointParcel.findFirst({ where: { vendorOrder: { trackingNumber: tracking.toUpperCase(), order: { customerId: customer.id } } }, include: rpParcelFull });
  if (!p) throw notFound('Parcel');
  return p;
}

customerLogisticsRoutes.get('/parcels/:trackingNumber/collection', self, validate(param, 'params'), asyncHandler(async (req, res) => {
  const p = await own(req.user!.id, String(req.params.trackingNumber));
  const now = new Date();
  res.json({
    trackingNumber: p.vendorOrder.trackingNumber, status: p.status,
    retailPoint: { name: p.retailPoint.name, address: [p.retailPoint.address, p.retailPoint.suburb, p.retailPoint.city].filter(Boolean).join(', '), openingHours: p.retailPoint.openingHours, phone: p.retailPoint.phone },
    readyAt: p.readyAt?.toISOString() ?? null, collectBy: p.holdUntil?.toISOString() ?? null, expired: p.status === 'READY' && !!p.holdUntil && p.holdUntil <= now,
    locked: !!p.lockedUntil && p.lockedUntil > now, lockedUntil: p.lockedUntil && p.lockedUntil > now ? p.lockedUntil.toISOString() : null,
  });
}));

/** "I lost my code": a fresh code goes out by email, SMS and the app, and the old one stops working. At most once every 5 minutes. */
customerLogisticsRoutes.post('/parcels/:trackingNumber/collection-code', self, validate(param, 'params'), asyncHandler(async (req, res) => {
  const p = await own(req.user!.id, String(req.params.trackingNumber));
  if (p.status !== 'READY') throw conflict('This parcel is not waiting for collection.');
  if (p.holdUntil && p.holdUntil <= new Date()) throw conflict('The holding time is over, so this parcel can no longer be collected.');
  const recent = await prisma.shipmentEvent.findFirst({ where: { vendorOrderId: p.vendorOrderId, type: 'CODE_RESENT', createdAt: { gt: new Date(Date.now() - 5 * 60_000) } } });
  if (recent) throw new AppError(429, 'A new code was sent a moment ago. Please check your messages, or wait 5 minutes.', 'rate_limited');
  const after: After = [];
  let code = '';
  await prisma.$transaction(async (tx) => {
    code = await issueCode(tx, p, after, 'resend');
    await tx.shipmentEvent.create({ data: { vendorOrderId: p.vendorOrderId, type: 'CODE_RESENT', message: 'A new collection code was sent.', source: 'SYSTEM', visible: false } });
  });
  await runAfter(after);
  // The owner of the parcel sees the new code once, here, so the app can show it and its QR code. It is never listed or stored in clear.
  res.json({ sent: true, code, qrText: qrText(p.vendorOrder.trackingNumber, code) });
}));
