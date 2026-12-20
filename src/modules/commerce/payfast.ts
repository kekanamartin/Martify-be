import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';

/**
 * PayFast (https://developers.payfast.co.za). Three modes:
 *  - mock:    no PayFast account; the "payment page" is our own dev page and ITNs come from the
 *             dev simulator. Signature, amount and status checks still run on every ITN.
 *  - sandbox: sandbox.payfast.co.za with sandbox merchant details from the environment.
 *  - live:    www.payfast.co.za.
 * Credentials are only read from environment variables.
 */

export const payfastHosts = () => ({
  process: env.PAYFAST_MODE === 'live' ? 'https://www.payfast.co.za/eng/process' : 'https://sandbox.payfast.co.za/eng/process',
  validate: env.PAYFAST_MODE === 'live' ? 'https://www.payfast.co.za/eng/query/validate' : 'https://sandbox.payfast.co.za/eng/query/validate',
  refunds: 'https://api.payfast.co.za/refunds',
});

/** PayFast's URL encoding: like PHP urlencode (spaces as "+", upper-case hex). */
export function pfEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%[0-9a-f]{2}/g, (m) => m.toUpperCase());
}

/**
 * Signature for the payment form and for ITNs: the fields in the order they are sent (form) or
 * received (ITN), "signature" left out, then "&passphrase=..." when one is set; MD5.
 * The payment form leaves empty values out; an ITN signature covers every field PayFast posted,
 * empty ones included (PayFast's own sample code), so ITN checks pass includeEmpty.
 */
export function pfSignature(fields: [string, string][], passphrase = env.PAYFAST_PASSPHRASE, { includeEmpty = false } = {}): string {
  const parts = fields
    .filter(([k, v]) => k !== 'signature' && v !== undefined && v !== null && (includeEmpty || String(v) !== ''))
    .map(([k, v]) => `${k}=${pfEncode(String(v).trim())}`);
  if (passphrase) parts.push(`passphrase=${pfEncode(passphrase.trim())}`);
  return crypto.createHash('md5').update(parts.join('&')).digest('hex');
}

/** Field order required by PayFast for the payment form. */
const FORM_ORDER = [
  'merchant_id', 'merchant_key', 'return_url', 'cancel_url', 'notify_url', 'name_first', 'name_last', 'email_address', 'cell_number',
  'm_payment_id', 'amount', 'item_name', 'item_description', 'custom_str1', 'custom_str2',
];

export interface RedirectInput {
  reference: string;
  orderNumber: string;
  amount: number;
  firstName: string;
  lastName: string;
  email: string;
  itemName: string;
  /** Where the browser returns to (default: the order result page). */
  returnPath?: string;
}

/** The form the browser posts to PayFast (or, in mock mode, to the dev payment page). */
export function buildRedirect(p: RedirectInput) {
  const appUrl = env.APP_URL.replace(/\/$/, '');
  const apiUrl = env.API_PUBLIC_URL.replace(/\/$/, '');
  const values: Record<string, string> = {
    merchant_id: env.PAYFAST_MERCHANT_ID || 'mock-merchant',
    merchant_key: env.PAYFAST_MERCHANT_KEY || 'mock-key',
    return_url: p.returnPath ? `${appUrl}${p.returnPath}?topup=return` : `${appUrl}/payment/result?order=${encodeURIComponent(p.orderNumber)}&outcome=return`,
    cancel_url: p.returnPath ? `${appUrl}${p.returnPath}?topup=cancelled` : `${appUrl}/payment/result?order=${encodeURIComponent(p.orderNumber)}&outcome=cancelled`,
    notify_url: `${apiUrl}/api/v1/payments/payfast/itn`,
    name_first: p.firstName.slice(0, 100),
    name_last: p.lastName.slice(0, 100),
    email_address: p.email.slice(0, 100),
    m_payment_id: p.reference,
    amount: p.amount.toFixed(2),
    item_name: p.itemName.slice(0, 100),
    custom_str1: p.orderNumber,
  };
  const fields = FORM_ORDER.filter((k) => values[k]).map((k) => [k, values[k]] as [string, string]);
  const signature = pfSignature(fields);
  const url = env.PAYFAST_MODE === 'mock' ? `${apiUrl}/api/v1/dev/payfast/pay` : payfastHosts().process;
  return { mode: env.PAYFAST_MODE, method: 'POST' as const, url, fields: { ...Object.fromEntries(fields), signature } };
}

// ───────────────────────────── ITN checks

/** Normalises an IPv4-mapped IPv6 address ("::ffff:1.2.3.4" → "1.2.3.4"). */
export const normaliseIp = (ip: string | undefined | null) => (ip ?? '').replace(/^::ffff:/, '');

let hostCache: { at: number; ips: Set<string> } | null = null;

/** IP addresses of PayFast's ITN servers (resolved from PAYFAST_VALID_HOSTS, cached for 10 minutes). */
export async function payfastIps(resolve: (host: string) => Promise<string[]> = defaultResolve): Promise<Set<string>> {
  if (hostCache && Date.now() - hostCache.at < 600_000) return hostCache.ips;
  const ips = new Set<string>();
  for (const host of env.PAYFAST_VALID_HOSTS.split(',').map((h) => h.trim()).filter(Boolean)) {
    try {
      for (const ip of await resolve(host)) ips.add(ip);
    } catch (err) {
      logger.warn({ err, host }, 'could not resolve PayFast host');
    }
  }
  if (ips.size) hostCache = { at: Date.now(), ips };
  return ips;
}

async function defaultResolve(host: string) {
  const res = await dns.lookup(host, { all: true });
  return res.map((r) => r.address);
}

export async function isPayfastSource(ip: string, resolve?: (host: string) => Promise<string[]>) {
  const clean = normaliseIp(ip);
  if (!net.isIP(clean)) return false;
  return (await payfastIps(resolve)).has(clean);
}

/** Server-to-server confirmation: PayFast answers "VALID" for a genuine notification. */
export async function confirmWithPayfast(rawBody: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(payfastHosts().validate, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: rawBody });
    const text = (await res.text()).trim();
    return text === 'VALID';
  } catch (err) {
    logger.error({ err }, 'PayFast validate call failed');
    return false;
  }
}

/** Builds the raw form body PayFast sent, in the same order (used for the validate call). */
export const formBody = (fields: [string, string][]) => fields.map(([k, v]) => `${k}=${pfEncode(v)}`).join('&');

// ───────────────────────────── refunds

export interface RefundResult {
  ok: boolean;
  providerReference?: string;
  message?: string;
}

/** API signature: all header and body values sorted by name, url-encoded, plus the passphrase; MD5. */
export function apiSignature(values: Record<string, string>, passphrase = env.PAYFAST_PASSPHRASE) {
  const all: Record<string, string> = { ...values, ...(passphrase ? { passphrase } : {}) };
  const str = Object.keys(all)
    .sort()
    .map((k) => `${k}=${pfEncode(String(all[k]))}`)
    .join('&');
  return crypto.createHash('md5').update(str).digest('hex');
}

/**
 * Asks PayFast to refund part or all of a payment (Refunds API). Mock mode succeeds without a call.
 * The sandbox call adds ?testing=true. Must be tested against the sandbox before going live.
 */
export async function requestRefund(pfPaymentId: string, amountCents: number, reason: string, fetchImpl: typeof fetch = fetch): Promise<RefundResult> {
  if (env.PAYFAST_MODE === 'mock') return { ok: true, providerReference: `mock-refund-${crypto.randomBytes(4).toString('hex')}` };
  const headers: Record<string, string> = { 'merchant-id': env.PAYFAST_MERCHANT_ID, version: 'v1', timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00') };
  const body = { amount: String(amountCents), reason: reason.slice(0, 255) };
  const signature = apiSignature({ ...headers, ...body });
  const url = `${payfastHosts().refunds}/${encodeURIComponent(pfPaymentId)}${env.PAYFAST_MODE === 'sandbox' ? '?testing=true' : ''}`;
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { ...headers, signature, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { ok: false, message: String((data as { data?: { message?: string } }).data?.message ?? data.message ?? `PayFast answered ${res.status}`) };
    return { ok: true, providerReference: String((data as { data?: { response?: unknown } }).data?.response ?? pfPaymentId) };
  } catch (err) {
    logger.error({ err }, 'PayFast refund call failed');
    return { ok: false, message: 'PayFast could not be reached.' };
  }
}
