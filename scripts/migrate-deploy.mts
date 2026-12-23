/**
 * Applies the database migrations to a hosted database (staging or production) through its DIRECT connection address.
 *
 *   npm run db:deploy:direct              applies pending migrations (prisma migrate deploy)
 *   npm run db:deploy:direct -- --status  only shows which migrations are applied (prisma migrate status)
 *
 * Why a separate command: the running API uses the pooled DATABASE_URL (many short connections through the provider's pooler).
 * Migrations need a direct connection, so this script copies DIRECT_URL into DATABASE_URL for this one command only.
 * Never run it from the API or at request time. Run it before promoting a new deployment.
 *
 * Put DIRECT_URL in your shell for the run (not in a file that is committed). The password is never printed.
 * A database that is not on this computer needs --yes, so a wrong address cannot be used by accident.
 */
import 'dotenv/config';
import { spawnSync } from 'node:child_process';

const direct = process.env.DIRECT_URL;
if (!direct) {
  console.error('Set DIRECT_URL (the direct, non-pooled PostgreSQL address) for this command. Nothing was changed.');
  process.exit(1);
}
let host: string;
let database: string;
try {
  const u = new URL(direct);
  host = u.hostname;
  database = decodeURIComponent(u.pathname.replace(/^\//, ''));
} catch {
  console.error('DIRECT_URL is not a valid PostgreSQL address.');
  process.exit(1);
}
const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
const statusOnly = process.argv.includes('--status');
console.log(`Database: ${database} on ${host}${local ? ' (this computer)' : ''}`);
if (!local && !process.argv.includes('--yes') && !statusOnly) {
  console.error('This database is not on this computer. Check the name above, then run again with --yes to apply the migrations.');
  process.exit(1);
}
const result = spawnSync('npx', ['prisma', 'migrate', statusOnly ? 'status' : 'deploy'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, DATABASE_URL: direct },
});
process.exit(result.status ?? 1);
