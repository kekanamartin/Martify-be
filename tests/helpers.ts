import request from 'supertest';
import { createApp } from '../src/app';
import { readOutbox } from '../src/services/outbox';
import { SEED_PASSWORD } from '../src/seed/data';

export const app = createApp();
export const api = () => request(app);
export const P = '/api/v1';

/** Latest 6-digit code emailed to this address (from the mock mail driver). */
export function lastCode(email: string): string {
  const msg = readOutbox(email).find((m) => m.channel === 'email' && /\b\d{6}\b/.test(m.text));
  if (!msg) throw new Error(`No code emailed to ${email}`);
  return /\b(\d{6})\b/.exec(msg.text)![1];
}

/** Signs in (completing the email 2FA step for staff) and returns a Bearer token. */
export async function login(email: string, password = SEED_PASSWORD): Promise<string> {
  const res = await api().post(`${P}/auth/login`).send({ email, password });
  if (res.status !== 200) throw new Error(`login ${email} failed: ${res.status} ${JSON.stringify(res.body)}`);
  if (!res.body.twoFactorRequired) return res.body.token;
  const done = await api().post(`${P}/auth/login/2fa`).send({ challengeToken: res.body.challengeToken, code: lastCode(email) });
  if (done.status !== 200) throw new Error(`2FA ${email} failed: ${done.status}`);
  return done.body.token;
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export const ACCOUNTS = {
  super: 'superadmin@martify.test',
  marketplace: 'marketplace.admin@martify.test',
  finance: 'finance.admin@martify.test',
  warehouse: 'warehouse.gp@martify.test',
  dc: 'dc.gp@martify.test',
  retail: 'retailpoint.rosebank@martify.test',
  vendor: 'vendor.ubuntu@martify.test',
  vendorPending: 'vendor.kiln@martify.test',
  vendorSuspended: 'vendor.tanner@martify.test',
  driver: 'driver@martify.test',
  customer: 'customer@martify.test',
};

/** A tiny valid PDF for upload tests. */
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
/** A 1×1 PNG. */
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5a40000000049454e44ae426082', 'hex');
