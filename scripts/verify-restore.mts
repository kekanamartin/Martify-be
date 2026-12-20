/**
 * Proves a restore worked: compares the restored test database with the numbers saved in the backup's manifest
 * (every table's row count and the ledger totals), checks the restored files, then runs the ledger reconciliation
 * on the restored copy. Exit code 0 only if everything matches.
 *
 *   npm run restore:verify -- --from backups\martify-backup-20261221-101500 --db martify_restore_test [--files-to .\restore-files]
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { arg, client, filesInfo, isLocal, parseUrl, snapshot, withDatabase } from './backup-lib.mjs';

async function main() {
  const from = arg('from'); const dbName = arg('db');
  if (!from || !dbName) throw new Error('Usage: npm run restore:verify -- --from <backup folder> --db <restored database name> [--files-to <folder>]');
  if (!/restore|test/i.test(dbName)) throw new Error('Only a database whose name contains "restore" or "test" is checked.');
  const base = parseUrl(process.env.RESTORE_ADMIN_URL ?? process.env.DATABASE_URL ?? '');
  if (!isLocal(base)) throw new Error('Verification only works against a database server on this computer.');
  const manifest = JSON.parse(fs.readFileSync(path.join(path.resolve(from), 'manifest.json'), 'utf8'));
  const url = withDatabase(base, dbName);

  const problems: string[] = [];
  const prisma = client(url);
  const snap = await snapshot(prisma);
  await prisma.$disconnect();
  let rows = 0;
  for (const [table, n] of Object.entries<number>(manifest.tables)) {
    rows += n;
    if (snap.counts[table] !== n) problems.push(`Table ${table}: backup had ${n} rows, restored copy has ${snap.counts[table] ?? 'no such table'}.`);
  }
  for (const table of Object.keys(snap.counts)) if (!(table in manifest.tables)) problems.push(`Table ${table} exists in the copy but not in the backup.`);
  if (Number(snap.ledger.debit) !== Number(manifest.ledger.debit) || Number(snap.ledger.credit) !== Number(manifest.ledger.credit)) problems.push(`Ledger totals differ (backup ${manifest.ledger.debit}/${manifest.ledger.credit}, copy ${snap.ledger.debit}/${snap.ledger.credit}).`);
  console.log(`Compared ${Object.keys(manifest.tables).length} tables and ${rows} rows. Ledger debit ${snap.ledger.debit}, credit ${snap.ledger.credit}.`);

  const filesTo = arg('files-to');
  if (filesTo) {
    const got = filesInfo(path.resolve(filesTo));
    if (got.files !== manifest.files.files || got.bytes !== manifest.files.bytes) problems.push(`Files: backup had ${manifest.files.files} file(s) / ${manifest.files.bytes} bytes, restored folder has ${got.files} / ${got.bytes}.`);
    else console.log(`Files match: ${got.files} file(s), ${got.bytes} bytes.`);
  }

  // Ledger reconciliation on the restored copy only: the app's own check, pointed at the test database.
  process.env.DATABASE_URL = url;
  const { runReconciliation } = await import('../src/modules/finance/reconcile.js');
  const rec = await runReconciliation(null);
  console.log(`Ledger reconciliation on the restored copy: ${rec.ok ? 'OK, no differences' : `differences found`}.`);
  if (!rec.ok) problems.push('The ledger reconciliation found differences on the restored copy.');

  if (problems.length) { console.error('VERIFY FAILED:\n - ' + problems.join('\n - ')); process.exit(1); }
  console.log('VERIFY PASSED: the restored copy matches the backup.');
  process.exit(0);
}

main().catch((e) => { console.error(`VERIFY FAILED: ${e.message}`); process.exit(1); });
