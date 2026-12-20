import { z } from 'zod';
import { secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { notFound } from '../../lib/errors';
import { env } from '../../config/env';
import { buildItn, handleItn } from '../commerce/payments';

/**
 * Development only: a stand-in for the PayFast payment page and an ITN simulator, so the whole
 * payment flow can be tested without a public URL. Mounted only when PAYFAST_SIMULATOR=true and
 * NODE_ENV is not production (config/env.ts refuses that combination at start-up as well).
 *
 * The simulated ITN goes through exactly the same handler and checks as a real one.
 */
const r = secureRouter('/dev/payfast');

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Only send the browser back to our own storefront. */
function safeReturn(url: unknown, fallback: string) {
  const app = env.APP_URL.replace(/\/$/, '');
  return typeof url === 'string' && url.startsWith(`${app}/`) ? url : fallback;
}

function payPage(fields: Record<string, string>) {
  const hidden = ['m_payment_id', 'return_url', 'cancel_url'].map((k) => `<input type="hidden" name="${k}" value="${esc(fields[k])}">`).join('');
  const button = (outcome: string, label: string, bg: string) =>
    `<button name="outcome" value="${outcome}" style="background:${bg};color:#fff;border:0;border-radius:6px;padding:10px 16px;font-size:15px;cursor:pointer">${label}</button>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>PayFast (mock)</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;background:#f4f4f5;margin:0;padding:40px 16px">
<main style="max-width:420px;margin:auto;background:#fff;border-radius:10px;padding:24px;box-shadow:0 1px 3px #0002">
<p style="margin:0 0 4px;color:#b45309;font-size:13px;font-weight:600">DEVELOPMENT ONLY: NO MONEY MOVES</p>
<h1 style="margin:0 0 16px;font-size:20px">Mock PayFast payment</h1>
<p style="margin:4px 0">${esc(fields.item_name)}</p>
<p style="margin:4px 0;font-size:28px;font-weight:700">R ${esc(fields.amount)}</p>
<p style="margin:4px 0 20px;color:#555;font-size:13px">Reference ${esc(fields.m_payment_id)}</p>
<form method="post" action="${esc(env.API_PUBLIC_URL.replace(/\/$/, ''))}/api/v1/dev/payfast/complete" style="display:flex;gap:8px;flex-wrap:wrap">${hidden}
${button('COMPLETE', 'Pay now', '#15803d')}${button('FAILED', 'Payment fails', '#b91c1c')}${button('CANCELLED', 'Cancel', '#52525b')}
</form></main></body></html>`;
}

function sendPage(res: import('express').Response, html: string) {
  // The page posts to this API and then returns the browser to the storefront.
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action *; base-uri 'none'");
  res.type('html').send(html);
}

/** The browser lands here instead of PayFast when PAYFAST_MODE=mock. */
r.post('/pay', 'public', (req, res) => sendPage(res, payPage(req.body ?? {})));
r.get('/pay', 'public', (req, res) => sendPage(res, payPage(Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, String(v)])))));

const completeBody = z.object({
  m_payment_id: z.string().min(1).max(40),
  outcome: z.enum(['COMPLETE', 'FAILED', 'CANCELLED']),
  return_url: z.string().max(500).optional(),
  cancel_url: z.string().max(500).optional(),
});

/** Sends the ITN PayFast would send (server to server), then returns the browser like PayFast does. */
r.post('/complete', 'public', validate(completeBody), asyncHandler(async (req, res) => {
  const payment = await prisma.payment.findUnique({ where: { reference: req.body.m_payment_id }, include: { order: { select: { orderNumber: true } } } });
  if (!payment) {
    const top = await prisma.walletTopUp.findUnique({ where: { reference: req.body.m_payment_id } });
    if (!top) throw notFound('Payment');
    await handleItn(buildItn({ reference: top.reference, amount: top.amount }, { status: req.body.outcome, orderNumber: 'TOPUP' }), { sourceIp: '127.0.0.1', simulated: true });
    const appUrl = env.APP_URL.replace(/\/$/, '');
    res.redirect(303, safeReturn(req.body.outcome === 'CANCELLED' ? req.body.cancel_url : req.body.return_url, `${appUrl}/account/wallet?topup=${req.body.outcome}`));
    return;
  }
  // PayFast also sends an ITN (status CANCELLED) when the buyer cancels on its page.
  await handleItn(buildItn(payment, { status: req.body.outcome, orderNumber: payment.order.orderNumber }), { sourceIp: '127.0.0.1', simulated: true });
  const app = env.APP_URL.replace(/\/$/, '');
  const order = encodeURIComponent(payment.order.orderNumber);
  const target = req.body.outcome === 'CANCELLED'
    ? safeReturn(req.body.cancel_url, `${app}/payment/result?order=${order}&outcome=cancelled`)
    : safeReturn(req.body.return_url, `${app}/payment/result?order=${order}&outcome=return`);
  res.redirect(303, target);
}));

const itnBody = z.object({
  reference: z.string().min(1).max(40),
  status: z.enum(['COMPLETE', 'FAILED', 'CANCELLED', 'PENDING']).default('COMPLETE'),
  /** Send a different amount to test the amount check. */
  amount: z.coerce.number().positive().optional(),
  /** Send a wrong signature to test the signature check. */
  badSignature: z.boolean().default(false),
  /** Reuse a PayFast id to test replays. */
  pfPaymentId: z.string().max(40).optional(),
});

/** Fires a signed (or deliberately broken) ITN at the real handler and returns its verdict. */
r.post('/itn', 'public', validate(itnBody), asyncHandler(async (req, res) => {
  const payment = await prisma.payment.findUnique({ where: { reference: req.body.reference }, include: { order: { select: { orderNumber: true } } } });
  if (!payment) {
    const top = await prisma.walletTopUp.findUnique({ where: { reference: req.body.reference } });
    if (!top) throw notFound('Payment');
    const tp = buildItn({ reference: top.reference, amount: top.amount }, { status: req.body.status, amount: req.body.amount, badSignature: req.body.badSignature, pfPaymentId: req.body.pfPaymentId, orderNumber: 'TOPUP' });
    const tr = await handleItn(tp, { sourceIp: '127.0.0.1', simulated: true });
    res.status(tr.httpStatus).json({ result: tr.result, reason: tr.reason ?? null, payload: Object.fromEntries(tp) });
    return;
  }
  const pairs = buildItn(payment, { status: req.body.status, amount: req.body.amount, badSignature: req.body.badSignature, pfPaymentId: req.body.pfPaymentId, orderNumber: payment.order.orderNumber });
  const result = await handleItn(pairs, { sourceIp: '127.0.0.1', simulated: true });
  res.status(result.httpStatus).json({ result: result.result, reason: result.reason ?? null, payload: Object.fromEntries(pairs) });
}));

export default r;
