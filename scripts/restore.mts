/**
 * Restores a backup made by backup.mts into a SEPARATE local test database (and a separate files folder).
 *
 *   npm run restore -- --from backups\martify-backup-20261221-101500 --db martify_restore_test --files-to .\restore-files
 *
 * It never restores over the working database. Rules, all checked before anything is touched:
 *   - the server must be on this computer (localhost);
 *   - the target database name must contain "restore" or "test";
 *   - the target database must not exist yet, unless --drop-existing is given (then it is dropped and re-created);
 *   - the files folder must be empty or new.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { arg, client, flag, isLocal, parseUrl, pgTool, run, sha256File, withDatabase } from './backup-lib.mjs';

async function main() {
  const from = arg('from');
  const dbName = arg('db');
  if (!from || !dbName) throw new Error('Usage: npm run restore -- --from <backup folder> --db <new database name> [--files-to <folder>] [--drop-existing]');
  const dir = path.resolve(from);
  if (!fs.existsSync(path.join(dir, 'database.dump'))) throw new Error(`No database.dump in ${dir}.`);
  if (!/^[a-z0-9_]+$/i.test(dbName)) throw new Error('The database name may only use letters, numbers and underscores.');
  if (!/restore|test/i.test(dbName)) throw new Error('For safety the target database name must contain "restore" or "test". This script never overwrites the working database.');
  const base = parseUrl(process.env.RESTORE_ADMIN_URL ?? process.env.DATABASE_URL ?? '');
  if (!isLocal(base)) throw new Error('Restore only works against a database server on this computer.');
  if (base.database === dbName) throw new Error('The target must be a different database from the one in DATABASE_URL.');

  // Check the backup is intact before using it.
  const sums = fs.readFileSync(path.join(dir, 'checksums.sha256'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/));
  for (const [hash, file] of sums) if (sha256File(path.join(dir, file)) !== hash) throw new Error(`The backup file ${file} is damaged (checksum does not match).`);
  console.log('Backup files are intact (checksums match).');

  const admin = client(withDatabase(base, 'postgres'));
  try {
    const exists = (await admin.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM pg_database WHERE datname = '${dbName}'`))[0].n > 0n;
    if (exists && !flag('drop-existing')) throw new Error(`Database "${dbName}" already exists. Pick another name, or add --drop-existing to replace this test copy.`);
    if (exists) await admin.$executeRawUnsafe(`DROP DATABASE "${dbName}" WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
  } finally { await admin.$disconnect(); }

  console.log(`Restoring into "${dbName}" ...`);
  run(pgTool('pg_restore'), ['--no-owner', '--no-privileges', '--exit-on-error', '--host', base.host, '--port', base.port, '--username', base.user, '--dbname', dbName, path.join(dir, 'database.dump')], { PGPASSWORD: base.password });

  const filesTo = arg('files-to');
  if (filesTo && fs.existsSync(path.join(dir, 'files.tar.gz'))) {
    const target = path.resolve(filesTo);
    if (fs.existsSync(target) && fs.readdirSync(target).length > 0) throw new Error(`The files folder ${target} is not empty. Use a new or empty folder.`);
    fs.mkdirSync(target, { recursive: true });
    run('tar', ['-xzf', path.join(dir, 'files.tar.gz'), '-C', target]);
    console.log(`Files restored into ${target}`);
  }
  console.log(`Done. Test copy: ${withDatabase(base, dbName).replace(/:[^:@/]*@/, ':***@')}`);
  console.log('Next: npm run restore:verify -- --from <backup folder> --db ' + dbName);
}

main().catch((e) => { console.error(`RESTORE FAILED: ${e.message}`); process.exit(1); });
