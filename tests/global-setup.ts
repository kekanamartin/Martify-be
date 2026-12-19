import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { TEST_DATABASE_URL, TEST_ENV, TEST_PG_PORT } from './test-env';

/**
 * Starts a fresh, throwaway PostgreSQL 17 on localhost:5544 (embedded-postgres, no
 * Docker needed), applies the migrations and loads the seed. Removed after the run.
 * Set TEST_DATABASE_URL_EXTERNAL to use your own local test database instead.
 */
export default async function setup() {
  const root = path.resolve(__dirname, '..');
  const external = process.env.TEST_DATABASE_URL_EXTERNAL;
  const dataDir = path.join(root, '.test-pg');
  let pg: EmbeddedPostgres | null = null;
  if (!external) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'martify', password: 'martify', port: TEST_PG_PORT, persistent: false, onLog: () => undefined });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('martify_test');
  }
  const env = { ...process.env, ...TEST_ENV, DATABASE_URL: external ?? TEST_DATABASE_URL };
  execSync('npx prisma migrate deploy', { cwd: root, env, stdio: 'pipe' });
  execSync('npx tsx prisma/seed.ts', { cwd: root, env, stdio: 'pipe' });

  return async () => {
    await pg?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(path.join(root, '.test-storage'), { recursive: true, force: true });
  };
}
