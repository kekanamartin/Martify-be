import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';
import { commissionRateFor, getSetting } from '../src/services/settings';

describe('commercial settings', () => {
  it('seeds the recommended defaults', async () => {
    const rates = await getSetting<Record<string, number>>('commission.category_rates');
    expect(rates).toMatchObject({
      electronics: 6,
      appliances: 8,
      'tools-and-hardware': 10,
      'cleaning-equipment': 10,
      'packaging-materials': 10,
      automotive: 10,
      'home-and-kitchen': 12,
      furniture: 12,
      'office-supplies': 12,
      'garden-and-outdoor': 12,
      'personal-care': 12,
      'baby-and-kids': 12,
      'sports-and-leisure': 12,
      'fashion-and-accessories': 15,
    });
    expect(await getSetting('retail_point.collection_fee')).toBe(10);
    expect(await getSetting('retail_point.return_fee')).toBe(10);
    expect(await getSetting('delivery.free_threshold')).toBe(1000);
    expect(await getSetting('warehouse.handling_fee_small')).toBe(8);
    expect(await getSetting('warehouse.handling_fee_medium')).toBe(15);
    expect(await getSetting('warehouse.handling_fee_large')).toBe(30);
    expect(await getSetting('warehouse.storage_free_days')).toBe(35);
    expect(await getSetting('warehouse.storage_fee_per_item_week')).toBe(2);
  });

  it('public settings expose customer-facing values only', async () => {
    const res = await api().get(`${P}/settings/public`);
    expect(res.body['delivery.free_threshold']).toBe(1000);
    expect(res.body['retail_point.collection_fee']).toBeUndefined();
    expect(res.body['retention.unused_account_months']).toBeUndefined();
  });

  it('finance changes a money rule; the change is used at once and audited', async () => {
    const finance = await login(ACCOUNTS.finance);
    const res = await api().put(`${P}/admin/settings`).set(bearer(finance)).send({ values: { 'delivery.free_threshold': 1200, 'commission.category_rates': { ...(await getSetting<object>('commission.category_rates')), electronics: 7 } } });
    expect(res.status).toBe(200);
    expect((await api().get(`${P}/settings/public`)).body['delivery.free_threshold']).toBe(1200);
    expect(await commissionRateFor('electronics')).toBeCloseTo(0.07);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'setting.update', entityId: 'delivery.free_threshold' } });
    expect(log.before).toEqual({ value: 1000 });
    expect(log.after).toEqual({ value: 1200 });
    expect(log.actorEmail).toBe(ACCOUNTS.finance);
  });

  it('refuses invalid values', async () => {
    const finance = await login(ACCOUNTS.finance);
    expect((await api().put(`${P}/admin/settings`).set(bearer(finance)).send({ values: { 'delivery.free_threshold': -5 } })).status).toBe(422);
    expect((await api().put(`${P}/admin/settings`).set(bearer(finance)).send({ values: { 'commission.default_rate': 150 } })).status).toBe(422);
    expect((await api().put(`${P}/admin/settings`).set(bearer(finance)).send({ values: { 'wallet.top_up_enabled': 'yes' } })).status).toBe(422);
    expect((await api().put(`${P}/admin/settings`).set(bearer(finance)).send({ values: { 'made.up.key': 1 } })).status).toBe(422);
  });

  it('marketplace admins edit website content but not money rules; customers edit nothing', async () => {
    const mp = await login(ACCOUNTS.marketplace);
    expect((await api().put(`${P}/admin/settings`).set(bearer(mp)).send({ values: { 'delivery.free_threshold': 1 } })).status).toBe(403);
    const banners = [{ id: 'b1', title: 'Summer sale', subtitle: 'Up to 30% off', image: '/images/hero_marketplace.jpg', ctaLabel: 'Shop', ctaUrl: '/shop', active: true }];
    expect((await api().put(`${P}/admin/settings`).set(bearer(mp)).send({ values: { 'website.banners': banners } })).status).toBe(200);
    expect((await api().get(`${P}/home`)).body.banners[0].title).toBe('Summer sale');
    const customer = await login(ACCOUNTS.customer);
    expect((await api().put(`${P}/admin/settings`).set(bearer(customer)).send({ values: { 'website.banners': [] } })).status).toBe(403);
    expect((await api().get(`${P}/admin/settings`).set(bearer(customer))).status).toBe(403);
  });
});
