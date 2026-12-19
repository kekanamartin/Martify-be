/**
 * Runs a real PostgreSQL 17 server on this computer without Docker, using the
 * embedded-postgres package (PostgreSQL binaries from npm). For machines where
 * Docker Desktop is not installed. Data is kept in backend/.local-pg.
 *
 *   npm run db:local          (leave it running in its own terminal)
 *
 * It reads host, port, user, password and database from DATABASE_URL in .env.
 * This is for local development only; it never connects to any remote service.
 */
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import EmbeddedPostgres from 'embedded-postgres';

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://martify:martify@localhost:5432/martify');
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('db:local only runs a database on localhost. Check DATABASE_URL.');
  }
  const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.local-pg');
  const fresh = !fs.existsSync(path.join(dataDir, 'PG_VERSION'));
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    port: Number(url.port || 5432),
    persistent: true,
    onLog: () => undefined,
  });
  if (fresh) await pg.initialise();
  await pg.start();
  const db = url.pathname.replace(/^\//, '') || 'martify';
  try {
    await pg.createDatabase(db);
  } catch {
    /* already exists */
  }
  console.log(`Local PostgreSQL is running on localhost:${url.port || 5432} (database "${db}"). Press Ctrl+C to stop.`);
  const stop = async () => {
    await pg.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  setInterval(() => undefined, 1 << 30);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
