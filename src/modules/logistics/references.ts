import type { Tx } from '../commerce/common';

/** Gap-free yearly references such as IBS-26-000001 (the counter row is locked inside the transaction). */
export async function nextReference(tx: Tx, prefix: 'IBS' | 'TRF' | 'MAN' | 'RET' | 'PO' | 'STL') {
  const yy = String(new Date().getFullYear()).slice(-2);
  const key = `${prefix}-${yy}`;
  const row = await tx.$queryRaw<{ v: number }[]>`INSERT INTO "document_counters" ("key", "next_value", "updated_at") VALUES (${key}, 2, NOW()) ON CONFLICT ("key") DO UPDATE SET "next_value" = "document_counters"."next_value" + 1, "updated_at" = NOW() RETURNING "next_value" - 1 AS v`;
  return `${prefix}-${yy}-${String(row[0].v).padStart(6, '0')}`;
}
