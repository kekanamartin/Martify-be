import crypto from 'node:crypto';
import { env } from '../../config/env';
import { getSettings } from '../../services/settings';

/**
 * Retail Point collection codes. Only a keyed hash is stored (HMAC-SHA256 with the server's data
 * key), so a database leak does not reveal a usable code. Digits, attempts and lock time come from Settings.
 */
export interface CodeRules {
  digits: number;
  maxAttempts: number;
  lockMinutes: number;
}

export async function codeRules(): Promise<CodeRules> {
  const s = await getSettings(['retail_point.otp_digits', 'retail_point.otp_max_attempts', 'retail_point.otp_lock_minutes']);
  return {
    digits: Math.min(10, Math.max(4, Number(s['retail_point.otp_digits'] ?? 6))),
    maxAttempts: Math.max(1, Number(s['retail_point.otp_max_attempts'] ?? 5)),
    lockMinutes: Math.max(1, Number(s['retail_point.otp_lock_minutes'] ?? 30)),
  };
}

export const generateCode = (digits: number) => String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');

export const hashCode = (parcelId: string, code: string) => crypto.createHmac('sha256', Buffer.from(env.DATA_ENCRYPTION_KEY, 'hex')).update(`${parcelId}:${code}`).digest('hex');

export function codeMatches(parcelId: string, code: string, storedHash: string | null) {
  if (!storedHash) return false;
  const a = Buffer.from(hashCode(parcelId, code), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The text a QR code carries: the operator's scanner posts it to the collect endpoint. */
export const qrText = (trackingNumber: string, code: string) => `martify:collect:${trackingNumber}:${code}`;

const QR = /^martify:collect:([A-Za-z0-9]+):(\d{4,10})$/;
/** Accepts the plain digits, or the whole QR text. */
export function parseCode(input: string): { trackingNumber?: string; code: string } {
  const m = QR.exec(input.trim());
  return m ? { trackingNumber: m[1].toUpperCase(), code: m[2] } : { code: input.trim() };
}
