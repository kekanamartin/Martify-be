import crypto from 'node:crypto';
import type { Payment, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { env } from '../../config/env';
import { completeTopUp, failTopUp } from '../finance/wallets';
import { confirmPayment, failPayment } from './orders';
import { confirmWithPayfast, formBody, isPayfastSource, pfSignature } from './payfast';
import { toCents } from './pricing';

export interface ItnResult {
  ok: boolean;
  result: 'processed' | 'duplicate' | 'rejected' | 'ignored';
  reason?: string;
  httpStatus: number;
}

export interface ItnContext {
  sourceIp: string | null;
  simulated?: boolean;
  /** Injectable for tests. */
  confirm?: (raw: string) => Promise<boolean>;
  sourceCheck?: (ip: string) => Promise<boolean>;
}

const expectedMerchant = () => env.PAYFAST_MERCHANT_ID || 'mock-merchant';

/**
 * Handles one PayFast ITN. Before anything is marked paid it checks, in order:
 *  1. the signature (MD5 of the fields as received plus the passphrase),
 *  2. the merchant id,
 *  3. the source address (sandbox/live: must resolve from PAYFAST_VALID_HOSTS),
 *  4. that the payment exists and amount_gross equals what we asked for,
 *  5. PayFast's own confirmation (sandbox/live: POST back to /eng/query/validate must answer VALID),
 *  6. the payment_status.
 * Repeats of an ITN that was already processed change nothing ("duplicate").
 * The browser return page never calls this.
 */
export async function handleItn(pairs: [string, string][], ctx: ItnContext): Promise<ItnResult> {
  const f = Object.fromEntries(pairs);
  const log = async (result: ItnResult, payment: Payment | null) => {
    await prisma.paymentNotification.create({
      data: {
        paymentId: payment?.id ?? null,
        providerPaymentId: f.pf_payment_id ?? null,
        paymentStatus: f.payment_status ?? null,
        payload: Object.fromEntries(pairs.filter(([k]) => k !== 'signature')) as Prisma.InputJsonValue,
        sourceIp: ctx.sourceIp,
        result: result.result,
        reason: result.reason ?? null,
        simulated: Boolean(ctx.simulated),
      },
    }).catch((err) => logger.error({ err }, 'could not log ITN'));
    if (result.result === 'rejected') logger.warn({ reason: result.reason, ref: f.m_payment_id, ip: ctx.sourceIp }, 'PayFast ITN rejected');
    return result;
  };
  const reject = (reason: string, payment: Payment | null = null) => log({ ok: false, result: 'rejected', reason, httpStatus: 400 }, payment);

  if (!f.signature || pfSignature(pairs, undefined, { includeEmpty: true }) !== f.signature) return reject('Signature does not match');
  if (f.merchant_id && f.merchant_id !== expectedMerchant()) return reject('Merchant id does not match');
  if (env.PAYFAST_MODE !== 'mock') {
    const ok = await (ctx.sourceCheck ?? ((ip) => isPayfastSource(ip)))(ctx.sourceIp ?? '');
    if (!ok) return reject(`Source ${ctx.sourceIp} is not a PayFast server`);
  }
  const payment = f.m_payment_id ? await prisma.payment.findUnique({ where: { reference: f.m_payment_id } }) : null;
  if (!payment) {
    const top = f.m_payment_id ? await prisma.walletTopUp.findUnique({ where: { reference: f.m_payment_id } }) : null;
    if (top) return handleTopUpItn(top, pairs, f, ctx, log, reject);
    return reject('Unknown payment reference');
  }
  if (Math.abs(toCents(f.amount_gross) - toCents(payment.amount)) > 1) return reject(`Amount ${f.amount_gross} does not match ${Number(payment.amount).toFixed(2)}`, payment);
  if (payment.providerPaymentId && f.pf_payment_id && payment.providerPaymentId !== f.pf_payment_id) return reject('A different PayFast payment was already recorded for this reference', payment);
  if (env.PAYFAST_MODE !== 'mock') {
    const valid = await (ctx.confirm ?? ((raw) => confirmWithPayfast(raw)))(formBody(pairs));
    if (!valid) return reject('PayFast did not confirm the notification', payment);
  }

  const status = String(f.payment_status ?? '').toUpperCase();
  let outcome: 'processed' | 'duplicate';
  if (status === 'COMPLETE') {
    outcome = await confirmPayment(payment.id, { providerPaymentId: f.pf_payment_id ?? null, fee: f.amount_fee ? Number(f.amount_fee) : null, method: f.payment_method ?? null });
  } else if (status === 'FAILED' || status === 'CANCELLED') {
    outcome = await failPayment(payment.id, status, status === 'FAILED' ? 'PayFast reported the payment as failed' : 'The payment was cancelled at PayFast');
  } else {
    return log({ ok: true, result: 'ignored', reason: `Status ${status || 'missing'} needs no action`, httpStatus: 200 }, payment);
  }
  return log({ ok: true, result: outcome, httpStatus: 200 }, payment);
}

/** Builds a signed ITN like PayFast's (used by the dev simulator, the mock payment page and the tests). */
export function buildItn(payment: Pick<Payment, 'reference' | 'amount'>, opts: { status: 'COMPLETE' | 'FAILED' | 'CANCELLED' | 'PENDING'; amount?: number; pfPaymentId?: string; orderNumber?: string; badSignature?: boolean }): [string, string][] {
  const gross = opts.amount ?? Number(payment.amount);
  const fee = -Math.round(gross * 3.5) / 100;
  const pairs: [string, string][] = [
    ['m_payment_id', payment.reference],
    ['pf_payment_id', opts.pfPaymentId ?? String(crypto.randomInt(1_000_000, 9_999_999))],
    ['payment_status', opts.status],
    ['item_name', `Martify order ${opts.orderNumber ?? ''}`.trim()],
    ['item_description', ''],
    ['amount_gross', gross.toFixed(2)],
    ['amount_fee', fee.toFixed(2)],
    ['amount_net', (gross + fee).toFixed(2)],
    ['custom_str1', opts.orderNumber ?? ''],
    ['name_first', 'Test'],
    ['name_last', 'Buyer'],
    ['email_address', 'buyer@example.test'],
    ['merchant_id', expectedMerchant()],
  ];
  const signature = opts.badSignature ? 'deadbeefdeadbeefdeadbeefdeadbeef' : pfSignature(pairs, undefined, { includeEmpty: true });
  return [...pairs, ['signature', signature]];
}


/** The same checks as an order payment, for a wallet top-up. */
async function handleTopUpItn(
  top: { id: string; amount: unknown; providerPaymentId: string | null },
  pairs: [string, string][], f: Record<string, string>, ctx: ItnContext,
  log: (r: ItnResult, p: Payment | null) => Promise<ItnResult>, reject: (reason: string) => Promise<ItnResult>,
): Promise<ItnResult> {
  if (Math.abs(toCents(f.amount_gross) - toCents(top.amount)) > 1) return reject(`Amount ${f.amount_gross} does not match ${Number(top.amount).toFixed(2)}`);
  if (top.providerPaymentId && f.pf_payment_id && top.providerPaymentId !== f.pf_payment_id) return reject('A different PayFast payment was already recorded for this reference');
  if (env.PAYFAST_MODE !== 'mock') {
    const valid = await (ctx.confirm ?? ((raw) => confirmWithPayfast(raw)))(formBody(pairs));
    if (!valid) return reject('PayFast did not confirm the notification');
  }
  const status = String(f.payment_status ?? '').toUpperCase();
  let outcome: 'processed' | 'duplicate';
  if (status === 'COMPLETE') outcome = await completeTopUp(top.id, f.pf_payment_id ?? null, f.amount_fee ? Math.abs(toCents(f.amount_fee)) : null);
  else if (status === 'FAILED' || status === 'CANCELLED') outcome = await failTopUp(top.id, status);
  else return log({ ok: true, result: 'ignored', reason: `Status ${status || 'missing'} needs no action`, httpStatus: 200 }, null);
  return log({ ok: true, result: outcome, httpStatus: 200 }, null);
}
