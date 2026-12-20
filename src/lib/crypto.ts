import crypto from 'node:crypto';
import { env } from '../config/env';

const key = () => Buffer.from(env.DATA_ENCRYPTION_KEY, 'hex');
const previousKey = () => (env.DATA_ENCRYPTION_KEY_PREVIOUS ? Buffer.from(env.DATA_ENCRYPTION_KEY_PREVIOUS, 'hex') : null);

/** AES-256-GCM encryption for sensitive values (bank account numbers). Output: iv.tag.ciphertext (base64). */
export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

function open(payload: string, k: Buffer): string {
  const [iv, tag, data] = payload.split('.').map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** Reads a value with the current key, or with the previous key while a key rotation is in progress. */
export function decrypt(payload: string): string {
  try {
    return open(payload, key());
  } catch (err) {
    const prev = previousKey();
    if (!prev) throw err;
    return open(payload, prev);
  }
}

/** True when the value can only be read with the previous key (it still has to be re-encrypted). */
export function needsReencryption(payload: string): boolean {
  try { open(payload, key()); return false; } catch { return previousKey() !== null; }
}

const FILE_MAGIC = Buffer.from('MFENC1');
/** AES-256-GCM for files at rest: MFENC1 + iv + tag + data. */
export function encryptBuffer(plain: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([FILE_MAGIC, iv, cipher.getAuthTag(), data]);
}
export const isEncryptedBuffer = (b: Buffer) => b.length > FILE_MAGIC.length + 28 && b.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC);
/** Files saved before encryption was added are returned as they are. */
export function decryptBuffer(stored: Buffer): Buffer {
  if (!isEncryptedBuffer(stored)) return stored;
  const iv = stored.subarray(6, 18);
  const tag = stored.subarray(18, 34);
  const data = stored.subarray(34);
  const run = (k: Buffer) => {
    const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]);
  };
  try {
    return run(key());
  } catch (err) {
    const prev = previousKey();
    if (!prev) throw err;
    return run(prev);
  }
}

/** Shows only the last four characters of an account or document number. */
export const maskNumber = (last4: string) => `•••• ${last4.slice(-4)}`;

/** Keyed hash for one-time codes (never stored in plain text). */
export function hashCode(code: string): string {
  return crypto.createHmac('sha256', env.JWT_SECRET).update(code).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Six-digit numeric code. */
export function randomCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function randomPassword(): string {
  return crypto.randomBytes(9).toString('base64url') + 'A1!';
}
