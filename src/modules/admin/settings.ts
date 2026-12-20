import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { perm } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { forbidden, unprocessable } from '../../lib/errors';
import { audit } from '../../services/audit';
import { adminRouter as r } from './router';
import { weightBandsError } from '../commerce/pricing';

/**
 * Commercial settings (commissions, fees, limits, payout rules, return windows,
 * free-delivery threshold) and website content (banners, homepage). Money rules
 * need settings.commercial.write; website content needs website.manage.
 */
r.get('/settings', perm('settings.read', 'website.manage'), asyncHandler(async (req, res) => {
  const canCommercial = req.user!.permissions.has('settings.read');
  const rows = await prisma.setting.findMany({ where: canCommercial ? {} : { group: 'website' }, orderBy: [{ group: 'asc' }, { key: 'asc' }] });
  res.json({ items: rows });
}));

const numberTypes = new Set(['number', 'percent', 'money']);

function checkValue(type: string, key: string, value: unknown) {
  const fail = (m: string) => unprocessable(m, { fields: { [key]: m } });
  if (numberTypes.has(type)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw fail('Enter a number of 0 or more.');
    if (type === 'percent' && value > 100) throw fail('A percentage cannot be more than 100.');
  }
  if (type === 'boolean' && typeof value !== 'boolean') throw fail('Choose on or off.');
  if (type === 'text' && (typeof value !== 'string' || value.length > 500)) throw fail('Enter some text (500 characters at most).');
  if (key === 'returns.refund_destination' && value !== 'ORIGINAL' && value !== 'WALLET') throw fail('Choose "ORIGINAL" or "WALLET".');
  if (key === 'payout.run_weekday' && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 7)) throw fail('Enter a day from 1 (Monday) to 7 (Sunday).');
  if (key === 'wallet.max_balance' && typeof value === 'number' && value > 20000) throw fail('The wallet limit cannot be above R20 000.');
  if (key === 'delivery.fee_mode' && value !== 'per_order' && value !== 'per_vendor') throw fail('Choose "per_order" or "per_vendor".');
  if (key === 'warehouse.choice_mode' && value !== 'nearest' && value !== 'most_stock') throw fail('Choose "nearest" or "most_stock".');
  if (key === 'retail_point.reminder_days') {
    if (!Array.isArray(value) || value.length > 10 || value.some((d) => typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 60)) throw fail('Enter whole days between 1 and 60, separated by commas.');
  }
  if (key === 'warehouse.adjustment_reasons') {
    if (!Array.isArray(value) || value.length < 1 || value.length > 20 || value.some((r) => typeof r !== 'string' || !r.trim() || r.length > 60)) throw fail('Enter between 1 and 20 reasons, each up to 60 characters.');
    if (!value.includes('Other')) throw fail('Keep the reason "Other" in the list.');
  }
  if (key === 'delivery.weight_bands') {
    const err = weightBandsError(value);
    if (err) throw fail(err);
  }
  if (key === 'checkout.reservation_minutes' && (typeof value !== 'number' || value < 5 || value > 1440)) throw fail('Hold stock for between 5 and 1 440 minutes.');
  if (key === 'commission.category_rates') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Rates must be a list of category percentages.');
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v !== 'number' || v < 0 || v > 100) throw fail(`The rate for ${k} must be between 0 and 100.`);
    }
  }
}

r.put('/settings', perm('settings.commercial.write', 'website.manage'), validate(z.object({ values: z.record(z.unknown()) })), asyncHandler(async (req, res) => {
  const values = req.body.values as Record<string, unknown>;
  const keys = Object.keys(values);
  const rows = await prisma.setting.findMany({ where: { key: { in: keys } } });
  const unknown = keys.filter((k) => !rows.some((r0) => r0.key === k));
  if (unknown.length) throw unprocessable(`Unknown settings: ${unknown.join(', ')}`);
  for (const row of rows) {
    const needed = row.group === 'website' ? 'website.manage' : 'settings.commercial.write';
    if (!req.user!.permissions.has(needed)) throw forbidden(`You cannot change ${row.label}.`);
    checkValue(row.type, row.key, values[row.key]);
  }
  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      if (JSON.stringify(row.value) === JSON.stringify(values[row.key])) continue;
      await tx.setting.update({ where: { key: row.key }, data: { value: values[row.key] as Prisma.InputJsonValue, updatedById: req.user!.id } });
      await audit(req, 'setting.update', 'setting', row.key, { value: row.value }, { value: values[row.key] }, tx);
    }
  });
  res.json({ items: await prisma.setting.findMany({ where: { key: { in: keys } } }) });
}));
