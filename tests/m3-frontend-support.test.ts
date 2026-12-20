import { beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';

/** Small backend additions made for the Module 3 screens. */

const t: Record<string, string> = {};
beforeAll(async () => {
  for (const k of ['super', 'marketplace', 'warehouse', 'vendor'] as const) t[k] = await login(ACCOUNTS[k]);
  t.pickerGp = await login('picker.gp@martify.test');
});

describe('screens support', () => {
  it('gives the vendor the id of every option, so stock can be sent for it', async () => {
    const res = await api().get(`${P}/vendor/products`).set(bearer(t.vendor));
    expect(res.status).toBe(200);
    const withOptions = res.body.items.find((p: { variantRows: unknown[] }) => p.variantRows.length > 0);
    expect(withOptions).toBeTruthy();
    expect(withOptions.variantRows[0]).toMatchObject({ id: expect.any(String), sku: expect.any(String) });
  });

  it('shows the transfer destinations and settings only to people who may use them', async () => {
    const mgr = await api().get(`${P}/warehouse/me`).set(bearer(t.warehouse));
    expect(mgr.body.allWarehouses.length).toBe(9);
    expect(mgr.body.settings.adjustmentReasons).toContain('Other');
    const picker = await api().get(`${P}/warehouse/me`).set(bearer(t.pickerGp));
    expect(picker.status).toBe(200);
    expect(picker.body.allWarehouses).toEqual([]);
  });

  it('lets an administrator switch an idle warehouse off and on, and refuses warehouse staff', async () => {
    const wc = await prisma.warehouse.findFirstOrThrow({ where: { province: { code: 'NC' } } });
    const denied = await api().patch(`${P}/admin/logistics/warehouses/${wc.id}`).set(bearer(t.warehouse)).send({ active: false });
    expect(denied.status).toBe(403);
    const off = await api().patch(`${P}/admin/logistics/warehouses/${wc.id}`).set(bearer(t.marketplace)).send({ active: false });
    expect(off.status).toBe(200);
    expect(off.body.active).toBe(false);
    const on = await api().patch(`${P}/admin/logistics/warehouses/${wc.id}`).set(bearer(t.marketplace)).send({ active: true });
    expect(on.body.active).toBe(true);
    const list = await api().get(`${P}/admin/logistics/distribution-centres`).set(bearer(t.marketplace));
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBeGreaterThan(0);
  });

  it('checks the logistics settings that have a fixed shape', async () => {
    for (const [key, value] of [['warehouse.choice_mode', 'random'], ['retail_point.reminder_days', [0, 'x']], ['warehouse.adjustment_reasons', ['Damaged']]] as const) {
      const res = await api().put(`${P}/admin/settings`).set(bearer(t.super)).send({ values: { [key]: value } });
      expect(res.status, key).toBe(422);
    }
  });
});
