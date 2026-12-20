import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  APP_URL: z.string().url().default('http://localhost:5173'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_TTL: z.string().default('7d'),
  DATA_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'DATA_ENCRYPTION_KEY must be 64 hex characters'),
  // Optional: the key used before a rotation. Old data is still readable while it is re-encrypted with the new key.
  DATA_ENCRYPTION_KEY_PREVIOUS: z.string().regex(/^[0-9a-fA-F]{64}$/, 'DATA_ENCRYPTION_KEY_PREVIOUS must be 64 hex characters').optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./storage'),
  PUBLIC_FILES_URL: z.string().default('http://localhost:4000/files'),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  MAIL_DRIVER: z.enum(['console', 'smtp']).default('console'),
  MAIL_FROM: z.string().default('Martify <no-reply@martify.co.za>'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMS_DRIVER: z.enum(['mock']).default('mock'),
  QUEUE_DRIVER: z.enum(['pgboss', 'inline']).default('pgboss'),
  RUN_WORKER_IN_API: bool.default(true),
  // Shipday: "mock" (default, no account needed) or "live" (calls Shipday; needs SHIPDAY_API_KEY and SHIPDAY_WEBHOOK_SECRET).
  SHIPDAY_MODE: z.enum(['mock', 'live']).default('mock'),
  SHIPDAY_API_KEY: z.string().optional(),
  SHIPDAY_API_URL: z.string().url().default('https://api.shipday.com'),
  // Token Shipday sends in the webhook "token" header. Required for the webhook to accept anything.
  SHIPDAY_WEBHOOK_SECRET: z.string().optional(),
  // Development-only: lets staff advance or fail a mock delivery (/api/v1/logistics/simulator/*). Refused in production.
  SHIPDAY_SIMULATOR: bool.default(true),
  DEV_OUTBOX: bool.default(false),
  // Public base URL of this API (PayFast posts its ITN to API_PUBLIC_URL/api/v1/payments/payfast/itn).
  API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
  // PayFast: "mock" (no PayFast account needed, local only), "sandbox" or "live".
  PAYFAST_MODE: z.enum(['mock', 'sandbox', 'live']).default('mock'),
  PAYFAST_MERCHANT_ID: z.string().default(''),
  PAYFAST_MERCHANT_KEY: z.string().default(''),
  PAYFAST_PASSPHRASE: z.string().default(''),
  // Comma-separated host names whose IP addresses may send ITNs (PayFast's published list by default).
  PAYFAST_VALID_HOSTS: z.string().default('www.payfast.co.za,sandbox.payfast.co.za,w1w.payfast.co.za,w2w.payfast.co.za'),
  // Development-only ITN simulator and mock payment page (/api/v1/dev/payfast/*). Refused in production.
  PAYFAST_SIMULATOR: bool.default(false),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:\n' + parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'));
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';

if (isProd && env.DEV_OUTBOX) {
  throw new Error('DEV_OUTBOX must be false in production');
}
if (isProd && env.PAYFAST_SIMULATOR) {
  throw new Error('PAYFAST_SIMULATOR must be false in production');
}
if (isProd && env.PAYFAST_MODE === 'mock') {
  throw new Error('PAYFAST_MODE=mock is not allowed in production');
}
if (env.PAYFAST_MODE !== 'mock' && (!env.PAYFAST_MERCHANT_ID || !env.PAYFAST_MERCHANT_KEY)) {
  throw new Error('PAYFAST_MERCHANT_ID and PAYFAST_MERCHANT_KEY are required when PAYFAST_MODE is sandbox or live');
}
if (env.SHIPDAY_MODE === 'live' && (!env.SHIPDAY_API_KEY || !env.SHIPDAY_WEBHOOK_SECRET)) {
  throw new Error('SHIPDAY_API_KEY and SHIPDAY_WEBHOOK_SECRET are required when SHIPDAY_MODE=live');
}
if (isProd && env.SHIPDAY_MODE === 'mock') {
  throw new Error('SHIPDAY_MODE=mock is not allowed in production');
}
if (isProd && /^0+$/.test(env.DATA_ENCRYPTION_KEY)) {
  throw new Error('Set a real DATA_ENCRYPTION_KEY in production');
}
if (env.CORS_ORIGINS.split(',').some((o) => o.trim() === '*')) {
  throw new Error('CORS_ORIGINS must list the real website addresses, not *');
}
if (isProd && env.JWT_SECRET.length < 32) {
  throw new Error('Use a JWT_SECRET of at least 32 characters in production');
}
if (isProd && env.CORS_ORIGINS.split(',').some((o) => !/^https:\/\//.test(o.trim()))) {
  throw new Error('CORS_ORIGINS must be https addresses in production');
}
