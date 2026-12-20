import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { forbidden, notFound } from '../../lib/errors';
import { audit } from '../../services/audit';
import { YMD, vendorFor } from '../commerce/common';
import { adminRouter as admin } from '../admin/router';
import { REPORTS, reportJson, runReport, type ReportDef } from './engine';
import { dashboardFigures } from './summary';
import { sendExport } from './export';

const query = z.object({
  from: z.string().regex(YMD, 'Use a date like 2026-01-31.').optional(),
  to: z.string().regex(YMD, 'Use a date like 2026-01-31.').optional(),
  format: z.enum(['json', 'csv', 'xlsx']).default('json'),
}).refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'The start date must be on or before the end date.', path: ['from'] });
const keyParam = z.object({ key: z.string().regex(/^[a-z-]{3,40}$/) });
const listItem = (d: ReportDef) => ({ key: d.key, title: d.title, description: d.description, group: d.group });

/** Staff may run a report when they hold the permission it needs (Finance and Super Admin hold all of them). */
const allowedFor = (perms: Set<string>) => REPORTS.filter((d) => perms.has(d.access));

admin.get('/reports/view', perm('reports.read', 'finance.read'), asyncHandler(async (req, res) => {
  res.json({ items: allowedFor(req.user!.permissions).map(listItem) });
}));

admin.get('/reports/view/:key', perm('reports.read', 'finance.read'), validate(keyParam, 'params'), validate(query, 'query'), asyncHandler(async (req, res) => {
  const def = REPORTS.find((d) => d.key === req.params.key);
  if (!def) throw notFound('Report');
  if (!req.user!.permissions.has(def.access)) throw forbidden();
  const q = req.query as unknown as z.infer<typeof query>;
  const result = (await runReport(def.key, { from: q.from, to: q.to }))!;
  if (q.format === 'json') { res.json(reportJson(result)); return; }
  await audit(req, 'report.export', 'report', def.key, null, { format: q.format, from: q.from ?? null, to: q.to ?? null });
  sendExport(res, q.format, result.title, result.columns, result.rows, result.totals);
}));

/** Headline figures for the admin overview and the Finance dashboard. */
admin.get('/finance/summary', perm('finance.read'), validate(query.innerType().pick({ from: true, to: true }), 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as { from?: string; to?: string };
  res.json(await dashboardFigures(q.from, q.to));
}));

// ───────────── vendors: their own sales, commission, stock and refund reports only
export const vendorReportRoutes = secureRouter('/vendor/reports');
const own = perm('vendor.finance', 'vendor.orders');

vendorReportRoutes.get('/view', own, asyncHandler(async (_req, res) => {
  res.json({ items: REPORTS.filter((d) => d.vendor).map(listItem) });
}));

vendorReportRoutes.get('/view/:key', own, validate(keyParam, 'params'), validate(query, 'query'), asyncHandler(async (req, res) => {
  const def = REPORTS.find((d) => d.key === req.params.key && d.vendor);
  if (!def) throw notFound('Report');
  const v = await vendorFor(req);
  const q = req.query as unknown as z.infer<typeof query>;
  const result = (await runReport(def.key, { from: q.from, to: q.to, vendorId: v.id }))!;
  if (q.format === 'json') { res.json(reportJson(result)); return; }
  await audit(req, 'report.export', 'report', def.key, null, { format: q.format, vendorId: v.id });
  sendExport(res, q.format, result.title, result.columns, result.rows, result.totals);
}));
