import type { Response } from 'express';
import { toCsv, toXlsx, type SheetColumn } from '../../lib/spreadsheet';

export type ExportFormat = 'json' | 'csv' | 'xlsx';
const fileSafe = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report';

/** Sends a CSV or Excel download. Rows hold money in cents; the file shows rand with two decimals. */
export function sendExport(res: Response, format: 'csv' | 'xlsx', name: string, columns: SheetColumn[], rows: Record<string, unknown>[], totals?: Record<string, unknown> | null) {
  const stamp = new Date().toISOString().slice(0, 10);
  const base = `${fileSafe(name)}-${stamp}`;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
    res.send(toCsv(columns, rows, totals));
    return;
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
  res.send(toXlsx(name, columns, rows, totals));
}
