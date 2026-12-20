/**
 * Shared helpers for the backup, restore and verify scripts (backup.mts, restore.mts, verify-restore.mts).
 * Local use only: nothing here connects to a service on the internet.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

export const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

export interface Conn { host: string; port: string; user: string; password: string; database: string; url: string }

/** Splits a PostgreSQL URL into its parts. The password is never printed by any script. */
export function parseUrl(raw: string): Conn {
  const u = new URL(raw);
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  return { host: u.hostname, port: u.port || '5432', user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database, url: raw };
}

/** The same server, another database. */
export const withDatabase = (c: Conn, database: string) => {
  const u = new URL(c.url);
  u.pathname = `/${database}`;
  u.search = '';
  return u.toString();
};

export const isLocal = (c: Conn) => LOCAL_HOSTS.includes(c.host);

export function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return fallback;
}
export const flag = (name: string) => process.argv.includes(`--${name}`);

/** Finds a PostgreSQL tool: PG_BIN folder first, then the PATH. The tool must be the same major version as the server, or newer. */
export function pgTool(name: string): string {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  if (process.env.PG_BIN) return path.join(process.env.PG_BIN, exe);
  return exe;
}

export function run(cmd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.error) throw new Error(`Could not start "${cmd}". Install the PostgreSQL command-line tools, or set PG_BIN to the folder that holds ${cmd}. (${r.error.message})`);
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} failed: ${(r.stderr || r.stdout || '').trim().slice(0, 800)}`);
  return r.stdout;
}

export const sha256File = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Row count of every table in the database behind this client, plus the ledger's money totals. */
export async function snapshot(prisma: PrismaClient) {
  const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
  const counts: Record<string, number> = {};
  for (const t of tables) {
    if (t.table_name.startsWith('_') && t.table_name !== '_prisma_migrations') continue;
    const [{ n }] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t.table_name}"`);
    counts[t.table_name] = Number(n);
  }
  const [led] = await prisma.$queryRawUnsafe<{ debit: string; credit: string }[]>(`SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount END),0)::text AS debit, COALESCE(SUM(CASE WHEN direction='CREDIT' THEN amount END),0)::text AS credit FROM "ledger_lines"`);
  const [ver] = await prisma.$queryRawUnsafe<{ v: string }[]>(`SHOW server_version`);
  return { counts, ledger: { debit: led.debit, credit: led.credit }, serverVersion: ver.v };
}

export const client = (url: string) => new PrismaClient({ datasourceUrl: url, log: [] });

export function filesInfo(dir: string) {
  let files = 0; let bytes = 0;
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { files += 1; bytes += fs.statSync(p).size; } } };
  if (fs.existsSync(dir)) walk(dir);
  return { files, bytes };
}
