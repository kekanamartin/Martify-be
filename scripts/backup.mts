/**
 * Backs up the Martify database (PostgreSQL) and the uploaded files into one dated folder.
 *
 *   npm run backup                                  (database from DATABASE_URL in .env, files from STORAGE_LOCAL_DIR)
 *   npm run backup -- --out D:\martify-backups      (another place for the backup folders)
 *
 * The folder holds: database.dump, files.tar.gz, manifest.json (row counts, ledger totals, sizes) and checksums.sha256.
 * The connection password is passed to pg_dump through the environment and is never written anywhere.
 * Private documents are stored encrypted. Keep a safe copy of DATA_ENCRYPTION_KEY separately: without it they cannot be read.
 *
 * Safety: only a database on this computer is backed up, unless the server owner sets MARTIFY_ALLOW_REMOTE_BACKUP=yes
 * on the production server itself.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { arg, client, filesInfo, isLocal, parseUrl, pgTool, run, sha256File, snapshot } from './backup-lib.mjs';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set. Copy .env.example to .env first.');
  const c = parseUrl(url);
  if (!isLocal(c) && process.env.MARTIFY_ALLOW_REMOTE_BACKUP !== 'yes') {
    throw new Error(`This database is not on this computer (${c.host}). For safety the script refuses. On the real server, the owner sets MARTIFY_ALLOW_REMOTE_BACKUP=yes.`);
  }
  const out = path.resolve(arg('out', process.env.BACKUP_DIR ?? './backups')!);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const dir = path.join(out, `martify-backup-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });

  const prisma = client(url);
  const snap = await snapshot(prisma);
  await prisma.$disconnect();

  console.log(`1/3 Dumping database "${c.database}" ...`);
  run(pgTool('pg_dump'), ['--format=custom', '--no-owner', '--no-privileges', '--host', c.host, '--port', c.port, '--username', c.user, '--file', path.join(dir, 'database.dump'), c.database], { PGPASSWORD: c.password });

  const filesDir = path.resolve(arg('files', process.env.STORAGE_LOCAL_DIR ?? './storage')!);
  const info = filesInfo(filesDir);
  console.log(`2/3 Packing ${info.files} uploaded file(s) from ${filesDir} ...`);
  if (info.files > 0) run('tar', ['-czf', path.join(dir, 'files.tar.gz'), '-C', filesDir, '.']);

  const manifest = { app: 'martify', createdAt: new Date().toISOString(), database: c.database, serverVersion: snap.serverVersion, tables: snap.counts, ledger: snap.ledger, files: info, hasFilesArchive: info.files > 0 };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const sums = fs.readdirSync(dir).filter((f) => f !== 'checksums.sha256').map((f) => `${sha256File(path.join(dir, f))}  ${f}`);
  fs.writeFileSync(path.join(dir, 'checksums.sha256'), `${sums.join('\n')}\n`);
  console.log(`3/3 Done. Backup folder: ${dir}`);
  console.log(`    ${Object.keys(snap.counts).length} tables, ${Object.values(snap.counts).reduce((a, b) => a + b, 0)} rows, ${info.files} file(s).`);
}

main().catch((e) => { console.error(`BACKUP FAILED: ${e.message}`); process.exit(1); });
