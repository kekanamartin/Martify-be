import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { SETTING_DEFAULTS } from './settings-defaults';

/** Reads settings from the database (the only source of commercial rules). */
export async function getSettings(keys?: string[]): Promise<Record<string, unknown>> {
  const rows = await prisma.setting.findMany({ where: keys ? { key: { in: keys } } : undefined });
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function getSetting<T = unknown>(key: string): Promise<T> {
  const row = await prisma.setting.findUnique({ where: { key } });
  if (!row) throw new Error(`Setting ${key} is missing. Run the seed.`);
  return row.value as T;
}

export async function getPublicSettings() {
  const rows = await prisma.setting.findMany({ where: { isPublic: true } });
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** Commission rate (0–1) for a top-level category slug, from settings. */
export async function commissionRateFor(categorySlug: string): Promise<number> {
  const s = await getSettings(['commission.category_rates', 'commission.default_rate']);
  const rates = (s['commission.category_rates'] ?? {}) as Record<string, number>;
  const pct = rates[categorySlug] ?? (s['commission.default_rate'] as number) ?? 0;
  return pct / 100;
}

/** Inserts any missing setting with its default (never overwrites an edited value). */
export async function ensureSettings(tx: Prisma.TransactionClient | typeof prisma = prisma) {
  for (const d of SETTING_DEFAULTS) {
    await tx.setting.upsert({
      where: { key: d.key },
      update: { group: d.group, label: d.label, description: d.description, type: d.type, isPublic: d.isPublic ?? false },
      create: { key: d.key, group: d.group, label: d.label, description: d.description, type: d.type, isPublic: d.isPublic ?? false, value: d.value as Prisma.InputJsonValue },
    });
  }
}
