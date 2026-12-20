import type { Prisma, RetailPointParcel } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { AppError, conflict } from '../../lib/errors';
import { notify } from '../../services/notifications';
import { getSettings } from '../../services/settings';
import { formatSaDateTime } from '../../lib/datetime';
import type { Actor, Tx } from '../commerce/common';
import { advance, notifyParcel, runAfter, type After } from './parcel';
import { codeMatches, codeRules, generateCode, hashCode, qrText } from './collection-code';
import { logisticsEvents } from './hooks';
import { openSenderReturn } from './returns-core';

/** Retail Point parcel handling shared by the staff routes, the customer "send me a new code" route and the background job. */

const rpParcelInclude = {
  vendorOrder: { include: { order: { include: { customer: { include: { user: true } } } } } },
  retailPoint: true,
} satisfies Prisma.RetailPointParcelInclude;
export type RpParcelFull = Prisma.RetailPointParcelGetPayload<{ include: typeof rpParcelInclude }>;
export const rpParcelFull = rpParcelInclude;

import { postRetailPointFee } from '../finance/postings';
const DAY = 86_400_000;

async function fee(tx: Tx, rp: { id: string }, type: 'COLLECTION' | 'RETURN', ref: { vendorOrderId?: string; returnRequestId?: string }, userId: string | null) {
  const key = type === 'COLLECTION' ? 'retail_point.collection_fee' : 'retail_point.return_fee';
  const amount = Number((await getSettings([key]))[key] ?? 10);
  const row = await tx.retailPointFee.create({ data: { retailPointId: rp.id, vendorOrderId: ref.vendorOrderId ?? null, returnRequestId: ref.returnRequestId ?? null, type, amount, createdById: userId } });
  await postRetailPointFee(tx, row);
  return row;
}
export const recordRetailPointFee = fee;

/** Creates a fresh collection code for a parcel on the shelf and tells the customer by email, in the app and by SMS. */
export async function issueCode(tx: Tx, p: RpParcelFull, after: After, reason: 'ready' | 'resend') {
  const rules = await codeRules();
  const code = generateCode(rules.digits);
  const holdUntil = p.holdUntil!;
  await tx.retailPointParcel.update({ where: { id: p.id }, data: { otpHash: hashCode(p.id, code), otpExpiresAt: holdUntil, otpAttempts: 0, lockedUntil: null } });
  const o = p.vendorOrder.order;
  const u = o.customer.user;
  after.push(async () => {
    await notify('retailpoint.ready', { userId: u.id, email: o.email, mobile: o.phone ?? u.mobile }, {
      firstName: u.firstName, trackingNumber: p.vendorOrder.trackingNumber, retailPointName: p.retailPoint.name,
      retailPointAddress: [p.retailPoint.address, p.retailPoint.suburb, p.retailPoint.city].filter(Boolean).join(', '), openingHours: p.retailPoint.openingHours ?? 'Ask the Retail Point',
      code, qrText: qrText(p.vendorOrder.trackingNumber, code), holdUntil: formatSaDateTime(holdUntil),
    }, `/account/orders/${o.orderNumber}`);
  });
  void reason;
  return code;
}

/** The operator puts the parcel on the shelf: the holding clock starts and the customer gets a one-time code. */
export async function markReady(tx: Tx, p: RpParcelFull, actor: Actor, after: After) {
  const s = await getSettings(['retail_point.hold_days']);
  const holdDays = Math.max(1, Number(s['retail_point.hold_days'] ?? 7));
  const now = new Date();
  const holdUntil = new Date(now.getTime() + holdDays * DAY);
  const { count } = await tx.retailPointParcel.updateMany({ where: { id: p.id, status: 'RECEIVED' }, data: { status: 'READY', readyAt: now, holdUntil, remindersSent: [], holdExpiredNoticeAt: null } });
  if (count !== 1) throw conflict('This parcel is not waiting to be put on the shelf.');
  await advance(tx, p.vendorOrder, 'READY_FOR_COLLECTION', actor, { type: 'READY_FOR_COLLECTION', message: `Ready for collection at ${p.retailPoint.name}.`, location: p.retailPoint.name, source: 'SCAN' });
  await issueCode(tx, { ...p, holdUntil }, after, 'ready');
  return holdUntil;
}

const failure = (status: number, message: string, code: string, details?: unknown) => new AppError(status, message, code, details);

/**
 * Collection with the one-time code. Rules (all from Settings): the code expires when the holding time ends,
 * and after too many wrong codes the parcel is locked for a while. Wrong tries are saved even though the request fails.
 */
export async function collectParcel(p: RpParcelFull, code: string, actor: Actor) {
  const now = new Date();
  if (p.status === 'COLLECTED') throw conflict('This parcel has already been collected.');
  if (p.status !== 'READY') throw conflict('This parcel is not ready for collection yet.');
  if (p.lockedUntil && p.lockedUntil > now) {
    const mins = Math.ceil((p.lockedUntil.getTime() - now.getTime()) / 60_000);
    throw failure(429, `Too many wrong codes. This parcel is locked for another ${mins} minute(s).`, 'locked', { lockedUntil: p.lockedUntil.toISOString() });
  }
  if (!p.otpHash || (p.otpExpiresAt && p.otpExpiresAt <= now) || (p.holdUntil && p.holdUntil <= now)) throw failure(410, 'The collection code has expired. The holding time is over.', 'code_expired');
  const rules = await codeRules();
  if (!codeMatches(p.id, code, p.otpHash)) {
    const upd = await prisma.retailPointParcel.update({ where: { id: p.id }, data: { otpAttempts: { increment: 1 } } });
    if (upd.otpAttempts >= rules.maxAttempts) {
      const lockedUntil = new Date(now.getTime() + rules.lockMinutes * 60_000);
      await prisma.retailPointParcel.update({ where: { id: p.id }, data: { lockedUntil, otpAttempts: 0 } });
      await prisma.shipmentEvent.create({ data: { vendorOrderId: p.vendorOrderId, type: 'COLLECTION_LOCKED', message: 'Collection locked after too many wrong codes.', source: 'SYSTEM', visible: false } });
      throw failure(429, `Too many wrong codes. This parcel is locked for ${rules.lockMinutes} minutes.`, 'locked', { lockedUntil: lockedUntil.toISOString() });
    }
    throw failure(422, `That code is not right. ${triesLeft(rules.maxAttempts - upd.otpAttempts)} left.`, 'wrong_code', { attemptsLeft: rules.maxAttempts - upd.otpAttempts });
  }
  const after: After = [];
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.retailPointParcel.updateMany({ where: { id: p.id, status: 'READY' }, data: { status: 'COLLECTED', collectedAt: now, collectedById: actor.id, otpHash: null, otpAttempts: 0, lockedUntil: null } });
    if (count !== 1) throw conflict('This parcel has already been collected.');
    await advance(tx, p.vendorOrder, 'COLLECTED_BY_CUSTOMER', actor, { type: 'COLLECTED', message: `Collected at ${p.retailPoint.name}.`, location: p.retailPoint.name, source: 'SCAN' });
    await tx.vendorOrder.update({ where: { id: p.vendorOrderId }, data: { deliveredAt: now } });
    await fee(tx, p.retailPoint, 'COLLECTION', { vendorOrderId: p.vendorOrderId }, actor.id);
  });
  after.push(() => notifyParcel(p.vendorOrderId, `Your parcel was collected at ${p.retailPoint.name}. Thank you for shopping with Martify.`, { sms: true }));
  after.push(async () => { logisticsEvents.emit('parcel.delivered', { vendorOrderId: p.vendorOrderId, orderId: p.vendorOrder.orderId, deliveredAt: now }); });
  await runAfter(after);
}

/** The holding time is over: the parcel leaves the Retail Point (return fee recorded) and goes back to Martify. */
export async function returnUncollected(p: RpParcelFull, actor: Actor, opts: { force?: boolean } = {}) {
  const now = new Date();
  if (p.status !== 'READY') throw conflict('Only a parcel that is waiting for collection can be returned.');
  if (!opts.force && p.holdUntil && p.holdUntil > now) throw conflict(`The customer can still collect this parcel until ${formatSaDateTime(p.holdUntil)}.`);
  const after: After = [];
  const ret = await prisma.$transaction(async (tx) => {
    const { count } = await tx.retailPointParcel.updateMany({ where: { id: p.id, status: 'READY' }, data: { status: 'RETURNED', returnedAt: now, returnedById: actor.id, otpHash: null } });
    if (count !== 1) throw conflict('This parcel was changed by someone else. Refresh and try again.');
    const sub = await advance(tx, p.vendorOrder, 'RETURNED_TO_SENDER', actor, { type: 'RETURNED_TO_SENDER', message: 'Not collected in time. The parcel is being returned to Martify.', location: p.retailPoint.name, source: 'SCAN' });
    const { ret: r } = await openSenderReturn(tx, { ...p.vendorOrder, status: sub.status }, 'UNCOLLECTED', { label: p.retailPoint.name, retailPointId: p.retailPointId }, after, actor);
    await fee(tx, p.retailPoint, 'RETURN', { vendorOrderId: p.vendorOrderId, returnRequestId: r.id }, actor.id);
    return r;
  });
  const o = p.vendorOrder.order;
  const u = o.customer.user;
  after.push(async () => {
    await notify('retailpoint.returned', { userId: u.id, email: o.email, mobile: o.phone ?? u.mobile }, { firstName: u.firstName, trackingNumber: p.vendorOrder.trackingNumber, retailPointName: p.retailPoint.name }, `/account/orders/${o.orderNumber}`);
  });
  await runAfter(after);
  return ret;
}

/**
 * Hourly job. Sends the reminders on the days in Settings (day 1, 4 and 6 by default) counted from the day the
 * parcel was put on the shelf, and flags parcels whose holding time has ended so the operator can return them.
 */
export async function runRetailPointJobs(now = new Date()) {
  const s = await getSettings(['retail_point.reminder_days']);
  const days = ((s['retail_point.reminder_days'] ?? [1, 4, 6]) as number[]).map(Number).filter((n) => n > 0).sort((a, b) => a - b);
  const ready = await prisma.retailPointParcel.findMany({ where: { status: 'READY' }, include: rpParcelInclude });
  let reminders = 0;
  let expired = 0;
  for (const p of ready) {
    if (!p.readyAt || !p.holdUntil) continue;
    try {
      if (p.holdUntil <= now) {
        if (!p.holdExpiredNoticeAt) {
          await prisma.retailPointParcel.update({ where: { id: p.id }, data: { holdExpiredNoticeAt: now } });
          await prisma.shipmentEvent.create({ data: { vendorOrderId: p.vendorOrderId, type: 'HOLD_EXPIRED', message: 'The holding time ended. The parcel can be returned.', location: p.retailPoint.name, source: 'SYSTEM', visible: false } });
          expired += 1;
        }
        continue;
      }
      const elapsed = Math.floor((now.getTime() - p.readyAt.getTime()) / DAY);
      const due = days.filter((d) => d <= elapsed && !p.remindersSent.includes(d));
      if (!due.length) continue;
      // If several are overdue (the job was down), send one reminder and mark them all as handled.
      const daysLeft = Math.max(1, Math.ceil((p.holdUntil.getTime() - now.getTime()) / DAY));
      const o = p.vendorOrder.order;
      const u = o.customer.user;
      await prisma.retailPointParcel.update({ where: { id: p.id }, data: { remindersSent: [...p.remindersSent, ...due] } });
      await notify('retailpoint.reminder', { userId: u.id, email: o.email, mobile: o.phone ?? u.mobile }, { firstName: u.firstName, trackingNumber: p.vendorOrder.trackingNumber, retailPointName: p.retailPoint.name, daysLeft, holdUntil: formatSaDateTime(p.holdUntil) }, `/account/orders/${o.orderNumber}`);
      reminders += 1;
    } catch (err) {
      logger.error({ err, parcelId: p.id }, 'retail point job failed for a parcel');
    }
  }
  return { reminders, expired };
}

export type { RetailPointParcel };
void env;

/** "1 try" or "4 tries". */
const triesLeft = (n: number) => `${n} ${n === 1 ? 'try' : 'tries'}`;
