import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Which kind of site this is: development (your computer), staging (a hosted test site) or production (the real shop).
  // Left empty it follows NODE_ENV: production when NODE_ENV=production, otherwise development.
  // Staging is run with NODE_ENV=production and APP_ENV=staging: strict secrets and https rules, but sandbox/test providers are allowed.
  APP_ENV: z.enum(['development', 'staging', 'production']).optional(),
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
  // Public base address of the file store, without a trailing slash. Product image addresses are built from it, so choose it once.
  // Left empty it is API_PUBLIC_URL + "/files" (the API serves public files itself). With a bucket or CDN, use its public address.
  PUBLIC_FILES_URL: z.string().optional(),
  // S3-compatible storage (AWS S3, Cloudflare R2, Backblaze B2, Supabase Storage, MinIO). Used when STORAGE_DRIVER=s3.
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  // "true" for MinIO and some providers that need bucket-in-path addresses.
  S3_FORCE_PATH_STYLE: bool.default(false),
  MAIL_DRIVER: z.enum(['console', 'smtp']).default('console'),
  MAIL_FROM: z.string().default('Martify <no-reply@martify.co.za>'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMS_DRIVER: z.enum(['mock']).default('mock'),
  QUEUE_DRIVER: z.enum(['pgboss', 'inline']).default('pgboss'),
  RUN_WORKER_IN_API: bool.default(true),
  // Secret that lets the scheduler (Vercel Cron) call /api/v1/internal/cron/<job>. Empty = those endpoints are switched off.
  CRON_SECRET: z.string().optional(),
  // Where the sign-in and one-time-code limits are counted: "memory" (one server) or "postgres" (shared by every server instance).
  // Empty = postgres on Vercel, memory everywhere else.
  RATE_LIMIT_STORE: z.enum(['memory', 'postgres']).optional(),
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
  // Also the Shipday webhook address: API_PUBLIC_URL/api/v1/webhooks/shipday.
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

const raw = parsed.data;
const trimSlash = (v: string) => v.replace(/\/+$/, '');
export const appEnv: 'development' | 'staging' | 'production' = raw.APP_ENV ?? (raw.NODE_ENV === 'production' ? 'production' : 'development');

export const env = {
  ...raw,
  APP_ENV: appEnv,
  API_PUBLIC_URL: trimSlash(raw.API_PUBLIC_URL),
  APP_URL: trimSlash(raw.APP_URL),
  // One configurable base address for every stored or generated file address.
  PUBLIC_FILES_URL: trimSlash(raw.PUBLIC_FILES_URL?.trim() || `${trimSlash(raw.API_PUBLIC_URL)}/files`),
};
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
/** The real shop. */
export const isProduction = appEnv === 'production';
/** Staging and production: secrets, https and real services are checked strictly. */
export const isStrict = appEnv === 'staging' || appEnv === 'production';
/** Running on Vercel (serverless functions: no disk to keep files on, no long-running worker). */
export const onVercel = Boolean(process.env.VERCEL);

/** Words that show a value was copied from an example file and never replaced. */
const PLACEHOLDER = /replace|change[-_ ]?me|changeit|example|placeholder|your[-_ ]|dummy|sample|password|secret[-_ ]?here|xxxx|todo|test-secret|not-used/i;

/** True when a secret is too short, repeats one character or a short pattern, or looks like an example value. */
export function weakSecret(value: string, minLength = 32): string | null {
  if (value.length < minLength) return `must be at least ${minLength} characters`;
  if (PLACEHOLDER.test(value)) return 'still looks like the example value from .env.example (create a real one)';
  if (new Set(value.toLowerCase()).size < 10) return 'is too repetitive (use a long random value)';
  return null;
}

const isLocalAddress = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/|$)/i.test(u);
const how = 'Make one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';

if (env.CORS_ORIGINS.split(',').some((o) => o.trim() === '*')) {
  throw new Error('CORS_ORIGINS must list the real website addresses, not *');
}
if (env.PAYFAST_MODE !== 'mock' && (!env.PAYFAST_MERCHANT_ID || !env.PAYFAST_MERCHANT_KEY)) {
  throw new Error('PAYFAST_MERCHANT_ID and PAYFAST_MERCHANT_KEY are required when PAYFAST_MODE is sandbox or live');
}
if (env.SHIPDAY_MODE === 'live' && (!env.SHIPDAY_API_KEY || !env.SHIPDAY_WEBHOOK_SECRET)) {
  throw new Error('SHIPDAY_API_KEY and SHIPDAY_WEBHOOK_SECRET are required when SHIPDAY_MODE=live');
}
if (env.STORAGE_DRIVER === 's3' && (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY)) {
  throw new Error('STORAGE_DRIVER=s3 needs S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (and S3_ENDPOINT for providers other than AWS)');
}
if (env.CRON_SECRET !== undefined && env.CRON_SECRET !== '') {
  const weak = weakSecret(env.CRON_SECRET);
  if (weak && isStrict) throw new Error(`CRON_SECRET ${weak}. ${how}`);
}

// ───────────── staging and production
if (isStrict) {
  const where = `APP_ENV=${appEnv}`;
  const jwtProblem = weakSecret(env.JWT_SECRET);
  if (jwtProblem) throw new Error(`JWT_SECRET ${jwtProblem} (${where}). ${how}`);
  if (/^(.)\1*$/.test(env.DATA_ENCRYPTION_KEY) || new Set(env.DATA_ENCRYPTION_KEY.toLowerCase()).size < 6) {
    throw new Error(`Set a real DATA_ENCRYPTION_KEY (${where}): 64 random hex characters. ${how}`);
  }
  if (env.DEV_OUTBOX) throw new Error(`DEV_OUTBOX must be false (${where})`);
  if (env.PAYFAST_SIMULATOR) throw new Error(`PAYFAST_SIMULATOR must be false (${where})`);
  if (env.PAYFAST_MODE === 'mock') throw new Error(`PAYFAST_MODE=mock is not allowed (${where}); use sandbox for staging and live for production`);
  if (env.CORS_ORIGINS.split(',').some((o) => !/^https:\/\//.test(o.trim()))) {
    throw new Error(`CORS_ORIGINS must be https addresses (${where})`);
  }
  for (const name of ['APP_URL', 'API_PUBLIC_URL', 'PUBLIC_FILES_URL'] as const) {
    if (!/^https:\/\//.test(env[name]) || isLocalAddress(env[name])) throw new Error(`${name} must be the real public https address, not localhost (${where})`);
  }
  if (env.CORS_ORIGINS.split(',').some((o) => isLocalAddress(o.trim()))) throw new Error(`CORS_ORIGINS must not contain localhost (${where})`);
  if (onVercel && env.STORAGE_DRIVER === 'local') throw new Error('STORAGE_DRIVER=s3 is required on Vercel: functions cannot keep files on disk');
}
// ───────────── the real shop only
if (isProduction) {
  if (env.SHIPDAY_MODE === 'mock') throw new Error('SHIPDAY_MODE=mock is not allowed in production');
}
