import crypto from 'node:crypto';
import { TEST_DATABASE_URL } from './test-env';

/** Loads src/config/env.ts again with these values (the file checks everything when it is first read). */
async function loadEnv(overrides: Record<string, string | undefined>) {
  const saved = { ...process.env };
  const { vi } = await import('vitest');
  try {
    Object.assign(process.env, overrides);
    for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete process.env[k];
    vi.resetModules();
    return await import('../src/config/env.js');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const hex = (n: number) => crypto.randomBytes(n).toString('hex');
/** A correct staging configuration; each test breaks one thing. */
const staging = (): Record<string, string | undefined> => ({
  NODE_ENV: 'production',
  APP_ENV: 'staging',
  DATABASE_URL: TEST_DATABASE_URL,
  JWT_SECRET: hex(32),
  DATA_ENCRYPTION_KEY: hex(32),
  CORS_ORIGINS: 'https://shop-staging.martify.test',
  APP_URL: 'https://shop-staging.martify.test',
  API_PUBLIC_URL: 'https://api-staging.martify.test',
  PUBLIC_FILES_URL: 'https://files-staging.martify.test',
  STORAGE_DRIVER: 'local',
  DEV_OUTBOX: 'false',
  PAYFAST_SIMULATOR: 'false',
  PAYFAST_MODE: 'sandbox',
  PAYFAST_MERCHANT_ID: 'sandbox-merchant-id',
  PAYFAST_MERCHANT_KEY: 'sandbox-merchant-key',
  SHIPDAY_MODE: 'mock',
  QUEUE_DRIVER: 'inline',
  VERCEL: undefined,
  CRON_SECRET: undefined,
});

describe('environment rules for staging and production', () => {
  it('accepts a correct staging setup: sandbox PayFast and mock Shipday are allowed', async () => {
    const m = await loadEnv(staging());
    expect(m.appEnv).toBe('staging');
    expect(m.isStrict).toBe(true);
    expect(m.isProduction).toBe(false);
    expect(m.env.PUBLIC_FILES_URL).toBe('https://files-staging.martify.test');
  });

  it('refuses the JWT_SECRET placeholder from .env.example in staging and production', async () => {
    const placeholder = 'replace-this-with-a-long-random-string';
    expect(placeholder.length).toBeGreaterThanOrEqual(32); // it is long enough, so only the placeholder check can stop it
    await expect(loadEnv({ ...staging(), JWT_SECRET: placeholder })).rejects.toThrow(/JWT_SECRET.*example value/);
    await expect(loadEnv({ ...staging(), APP_ENV: 'production', SHIPDAY_MODE: 'live', SHIPDAY_API_KEY: 'k', SHIPDAY_WEBHOOK_SECRET: 'w', PAYFAST_MODE: 'live', JWT_SECRET: placeholder })).rejects.toThrow(/JWT_SECRET/);
  });

  it('refuses a JWT_SECRET shorter than 32 characters or made of one repeated character', async () => {
    await expect(loadEnv({ ...staging(), JWT_SECRET: hex(10) })).rejects.toThrow(/at least 32/);
    await expect(loadEnv({ ...staging(), JWT_SECRET: 'a'.repeat(48) })).rejects.toThrow(/repetitive/);
  });

  it('refuses an all-zero or repeated DATA_ENCRYPTION_KEY', async () => {
    await expect(loadEnv({ ...staging(), DATA_ENCRYPTION_KEY: '0'.repeat(64) })).rejects.toThrow(/DATA_ENCRYPTION_KEY/);
    await expect(loadEnv({ ...staging(), DATA_ENCRYPTION_KEY: '1'.repeat(64) })).rejects.toThrow(/DATA_ENCRYPTION_KEY/);
  });

  it('refuses mock PayFast, the payment simulator and the dev outbox in staging', async () => {
    await expect(loadEnv({ ...staging(), PAYFAST_MODE: 'mock' })).rejects.toThrow(/PAYFAST_MODE=mock/);
    await expect(loadEnv({ ...staging(), PAYFAST_SIMULATOR: 'true' })).rejects.toThrow(/PAYFAST_SIMULATOR/);
    await expect(loadEnv({ ...staging(), DEV_OUTBOX: 'true' })).rejects.toThrow(/DEV_OUTBOX/);
  });

  it('production still refuses mock Shipday and mock PayFast; staging allows mock Shipday', async () => {
    await expect(loadEnv({ ...staging(), APP_ENV: 'production' })).rejects.toThrow(/SHIPDAY_MODE=mock/);
    await expect(loadEnv({ ...staging(), APP_ENV: 'production', SHIPDAY_MODE: 'live', SHIPDAY_API_KEY: 'k', SHIPDAY_WEBHOOK_SECRET: 'w', PAYFAST_MODE: 'mock' })).rejects.toThrow(/PAYFAST_MODE=mock/);
    const ok = await loadEnv({ ...staging(), APP_ENV: 'production', SHIPDAY_MODE: 'live', SHIPDAY_API_KEY: 'k', SHIPDAY_WEBHOOK_SECRET: 'w', PAYFAST_MODE: 'live' });
    expect(ok.isProduction).toBe(true);
  });

  it('NODE_ENV=production without APP_ENV counts as production (the old behaviour)', async () => {
    await expect(loadEnv({ ...staging(), APP_ENV: undefined })).rejects.toThrow(/SHIPDAY_MODE=mock/);
  });

  it('refuses localhost, http and * addresses in staging', async () => {
    await expect(loadEnv({ ...staging(), API_PUBLIC_URL: 'http://localhost:4000' })).rejects.toThrow(/API_PUBLIC_URL/);
    await expect(loadEnv({ ...staging(), APP_URL: 'http://shop-staging.martify.test' })).rejects.toThrow(/APP_URL/);
    await expect(loadEnv({ ...staging(), PUBLIC_FILES_URL: undefined, API_PUBLIC_URL: 'https://api-staging.martify.test' })).resolves.toBeTruthy();
    await expect(loadEnv({ ...staging(), CORS_ORIGINS: 'http://localhost:5173' })).rejects.toThrow(/CORS_ORIGINS/);
    await expect(loadEnv({ ...staging(), CORS_ORIGINS: '*' })).rejects.toThrow(/CORS_ORIGINS/);
  });

  it('on Vercel the local disk is refused, and s3 needs its settings', async () => {
    await expect(loadEnv({ ...staging(), VERCEL: '1' })).rejects.toThrow(/STORAGE_DRIVER=s3/);
    await expect(loadEnv({ ...staging(), VERCEL: '1', STORAGE_DRIVER: 's3' })).rejects.toThrow(/S3_BUCKET/);
    const ok = await loadEnv({ ...staging(), VERCEL: '1', STORAGE_DRIVER: 's3', S3_BUCKET: 'martify-staging', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'key', S3_ENDPOINT: 'https://storage.martify.test' });
    expect(ok.onVercel).toBe(true);
  });

  it('refuses a weak CRON_SECRET in staging', async () => {
    await expect(loadEnv({ ...staging(), CRON_SECRET: 'short' })).rejects.toThrow(/CRON_SECRET/);
    await expect(loadEnv({ ...staging(), CRON_SECRET: hex(32) })).resolves.toBeTruthy();
  });

  it('development keeps working with the local defaults, and files default to API_PUBLIC_URL/files', async () => {
    const m = await loadEnv({ NODE_ENV: 'development', APP_ENV: undefined, PUBLIC_FILES_URL: undefined, API_PUBLIC_URL: 'http://localhost:4000', JWT_SECRET: 'replace-this-with-a-long-random-string', DEV_OUTBOX: 'true', PAYFAST_MODE: 'mock', SHIPDAY_MODE: 'mock', PAYFAST_SIMULATOR: 'true' });
    expect(m.appEnv).toBe('development');
    expect(m.isStrict).toBe(false);
    expect(m.env.PUBLIC_FILES_URL).toBe('http://localhost:4000/files');
  });

  it('weakSecret explains what is wrong', async () => {
    const { weakSecret } = await import('../src/config/env.js');
    expect(weakSecret(hex(32))).toBeNull();
    expect(weakSecret('replace-this-with-a-long-random-string')).toMatch(/example value/);
    expect(weakSecret('abc')).toMatch(/at least 32/);
  });
});
