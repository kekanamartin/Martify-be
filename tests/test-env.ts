/** Shared settings for the test database (a throwaway local PostgreSQL started by global-setup). */
export const TEST_PG_PORT = 5544;
export const TEST_DATABASE_URL = `postgresql://martify:martify@localhost:${TEST_PG_PORT}/martify_test?schema=public`;
export const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL: TEST_DATABASE_URL,
  JWT_SECRET: 'test-secret-not-used-anywhere-else-123456',
  DATA_ENCRYPTION_KEY: '1111111111111111111111111111111111111111111111111111111111111111',
  QUEUE_DRIVER: 'inline',
  STORAGE_LOCAL_DIR: './.test-storage',
  PUBLIC_FILES_URL: 'http://localhost:4000/files',
  MAIL_DRIVER: 'console',
  DEV_OUTBOX: 'true',
  LOG_LEVEL: 'silent',
  PAYFAST_MODE: 'mock',
  PAYFAST_MERCHANT_ID: 'test-merchant-id',
  PAYFAST_MERCHANT_KEY: 'test-merchant-key',
  PAYFAST_PASSPHRASE: 'test-passphrase-only',
  PAYFAST_SIMULATOR: 'true',
  API_PUBLIC_URL: 'http://localhost:4000',
  SHIPDAY_MODE: 'mock',
  SHIPDAY_WEBHOOK_SECRET: 'test-shipday-webhook-secret',
  CRON_SECRET: 'test-cron-secret-only-for-automated-tests',
  RATE_LIMIT_STORE: 'memory',
};
