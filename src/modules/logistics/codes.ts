import { prisma } from '../../lib/prisma';
import { unprocessable } from '../../lib/errors';
import { PdfDoc } from '../commerce/pdf';
import type { Tx } from '../commerce/common';

/** Martify barcode values (MPR + 8 digits) come from a gap-free counter, so a label can never repeat. */
export async function nextMartifyCode(tx: Tx) {
  const row = await tx.$queryRaw<{ v: number }[]>`INSERT INTO "document_counters" ("key", "next_value", "updated_at") VALUES ('martify-barcode', 2, NOW()) ON CONFLICT ("key") DO UPDATE SET "next_value" = "document_counters"."next_value" + 1, "updated_at" = NOW() RETURNING "next_value" - 1 AS v`;
  return `MPR${String(row[0].v).padStart(8, '0')}`;
}

/** Gives a product (or variant) its Martify barcode the first time it is needed. */
export async function ensureMartifyCode(tx: Tx, productId: string, variantId?: string | null) {
  if (variantId) {
    const v = await tx.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    if (v.martifyCode) return v.martifyCode;
    const code = await nextMartifyCode(tx);
    await tx.productVariant.update({ where: { id: variantId }, data: { martifyCode: code } });
    return code;
  }
  const p = await tx.product.findUniqueOrThrow({ where: { id: productId } });
  if (p.martifyCode) return p.martifyCode;
  const code = await nextMartifyCode(tx);
  await tx.product.update({ where: { id: productId }, data: { martifyCode: code } });
  return code;
}

export interface Candidate {
  productId: string;
  variantId?: string | null;
}

/**
 * Works out which expected line a scanned value belongs to. It accepts the Martify label, the
 * manufacturer barcode or the SKU, at product or variant level. Variant codes win over product codes.
 */
export async function resolveScan<T extends Candidate>(code: string, candidates: T[]): Promise<T> {
  const value = code.trim();
  if (!value) throw unprocessable('Scan or type a barcode.');
  const productIds = [...new Set(candidates.map((c) => c.productId))];
  const [products, variants] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, sku: true, barcode: true, martifyCode: true } }),
    prisma.productVariant.findMany({ where: { productId: { in: productIds } }, select: { id: true, productId: true, sku: true, barcode: true, martifyCode: true } }),
  ]);
  const same = (a?: string | null) => !!a && a.toLowerCase() === value.toLowerCase();
  const variantHit = variants.find((v) => same(v.martifyCode) || same(v.barcode) || same(v.sku));
  if (variantHit) {
    const c = candidates.find((x) => x.variantId === variantHit.id);
    if (c) return c;
  }
  const productHit = products.find((p) => same(p.martifyCode) || same(p.barcode) || same(p.sku));
  if (productHit) {
    const lines = candidates.filter((x) => x.productId === productHit.id);
    if (lines.length >= 1) return lines[0];
  }
  throw unprocessable('This barcode does not match any item on this list.');
}

// ───────────────────────────── Code 128 (subset B) and the label sheet

const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222',
  '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321',
  '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313', '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121',
  '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224',
  '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113',
  '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

/** Bar and space widths (in modules) for a Code 128 B barcode, including start, checksum and stop. */
export function code128(text: string): number[] {
  if (!/^[\x20-\x7e]+$/.test(text)) throw new Error('Code 128 B only holds printable ASCII.');
  const values = [104, ...[...text].map((c) => c.charCodeAt(0) - 32)];
  const sum = values.reduce((n, v, i) => n + v * (i === 0 ? 1 : i), 0);
  values.push(sum % 103, 106);
  return values.flatMap((v) => [...PATTERNS[v]].map(Number));
}

export interface LabelInput {
  code: string;
  name: string;
  sku: string;
  detail?: string;
}

/** A4 sheet of barcode labels, 3 columns × 8 rows. One label per entry (repeat an entry for several copies). */
export function renderLabelsPdf(labels: LabelInput[]): Buffer {
  const doc = new PdfDoc();
  const cols = 3;
  const rows = 8;
  const w = 180;
  const h = 96;
  const left = 22;
  const top = 30;
  labels.forEach((l, i) => {
    if (i > 0 && i % (cols * rows) === 0) doc.addPage();
    const slot = i % (cols * rows);
    const x = left + (slot % cols) * (w + 6);
    const y = top + Math.floor(slot / cols) * (h + 4);
    doc.text(x + 6, y + 14, l.name.slice(0, 34), { size: 8, bold: true });
    doc.text(x + 6, y + 25, `${l.sku}${l.detail ? ` · ${l.detail}` : ''}`.slice(0, 40), { size: 7 });
    const modules = code128(l.code);
    const total = modules.reduce((n, m) => n + m, 0);
    const unit = Math.min(1.4, (w - 24) / total);
    let bx = x + 12;
    modules.forEach((m, k) => {
      if (k % 2 === 0) doc.rect(bx, y + 32, m * unit, 40);
      bx += m * unit;
    });
    doc.text(x + w / 2 - 28, y + 86, l.code, { size: 9, bold: true });
  });
  if (!labels.length) doc.text(40, 60, 'No labels.');
  return doc.toBuffer();
}
