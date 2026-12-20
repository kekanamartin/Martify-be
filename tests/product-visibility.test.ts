import { ACCOUNTS, P, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';

describe('product visibility, search, filter and sort', () => {
  it('customers only see published products of approved vendors', async () => {
    const res = await api().get(`${P}/products?pageSize=48`);
    expect(res.status).toBe(200);
    const slugs = res.body.items.map((p: { id: string }) => p.id);
    // Seed: 15 published by the approved vendor; the suspended vendor's 3 and the draft/pending ones are hidden.
    expect(slugs).toContain('studio-anc-wireless-headphones');
    expect(slugs).not.toContain('full-grain-market-tote'); // suspended vendor
    expect(slugs).not.toContain('car-dashboard-phone-mount'); // pending review
    expect(slugs).not.toContain('wooden-building-blocks-100'); // draft
    for (const p of res.body.items) expect(p.vendorId).not.toBe('tanner-and-oak');
  });

  it('hidden products cannot be opened by their address either', async () => {
    for (const slug of ['full-grain-market-tote', 'car-dashboard-phone-mount', 'wooden-building-blocks-100']) {
      expect((await api().get(`${P}/products/${slug}`)).status, slug).toBe(404);
    }
    const ok = await api().get(`${P}/products/studio-anc-wireless-headphones`);
    expect(ok.status).toBe(200);
    expect(ok.body.variants).toEqual([{ name: 'Finish', options: ['Midnight Cobalt', 'Sand', 'Graphite'] }]);
    expect(ok.body.stock).toBe(14 + 42); // vendor stock + warehouse stock
    expect(ok.body.breadcrumb.map((b: { id: string }) => b.id)).toEqual(['electronics', 'audio']);
  });

  it('searches by words across name, brand, vendor and category', async () => {
    expect((await api().get(`${P}/products?q=kettle`)).body.items[0].id).toBe('precision-pour-over-kettle');
    expect((await api().get(`${P}/products?q=hearth brew`)).body.total).toBe(2);
    expect((await api().get(`${P}/products?q=UHT-DRL-18V`)).body.total).toBe(1);
    expect((await api().get(`${P}/products?q=leather`)).body.total).toBe(0); // only the suspended vendor sells leather
  });

  it('filters by category (including subcategories), brand, price and sale', async () => {
    const home = await api().get(`${P}/products?category=home-and-kitchen&pageSize=48`);
    expect(home.body.total).toBe(7); // 6 from Ubuntu + Karoo's tea towels (Module 2 seed)
    const tableware = await api().get(`${P}/products?subcategory=tableware`);
    expect(tableware.body.total).toBe(2);
    const cheap = await api().get(`${P}/products?maxPrice=600&pageSize=48`);
    for (const p of cheap.body.items) expect(p.price).toBeLessThanOrEqual(600);
    const sale = await api().get(`${P}/products?onSale=true&pageSize=48`);
    for (const p of sale.body.items) expect(p.compareAt).toBeGreaterThan(p.price);
    expect((await api().get(`${P}/products?brand=klang`)).body.total).toBe(3);
    expect((await api().get(`${P}/products?retailPointOnly=true&pageSize=48`)).body.items.map((p: { id: string }) => p.id)).not.toContain('ergonomic-mesh-office-chair');
  });

  it('sorts by price and paginates', async () => {
    const asc = await api().get(`${P}/products?sort=price-asc&pageSize=48`);
    const prices = asc.body.items.map((p: { price: number }) => p.price);
    expect(prices).toEqual([...prices].sort((a: number, b: number) => a - b));
    const page1 = await api().get(`${P}/products?sort=newest&pageSize=5&page=1`);
    const page2 = await api().get(`${P}/products?sort=newest&pageSize=5&page=2`);
    expect(page1.body.pages).toBe(5); // 21 live products (Module 2 seed added 6)
    expect(page1.body.items).toHaveLength(5);
    expect(page2.body.items[0].id).not.toBe(page1.body.items[0].id);
    expect((await api().get(`${P}/products?pageSize=500`)).status).toBe(422);
  });

  it('switching a category off hides its products and the category', async () => {
    const admin = await login(ACCOUNTS.marketplace);
    const cat = await prisma.category.findUniqueOrThrow({ where: { slug: 'garden-and-outdoor' } });
    expect((await api().get(`${P}/products?q=braai`)).body.total).toBe(2); // braai tool set + potjie pot
    await api().patch(`${P}/admin/categories/${cat.id}`).set(bearer(admin)).send({ active: false }).expect(200);
    expect((await api().get(`${P}/products?q=braai`)).body.total).toBe(0);
    expect((await api().get(`${P}/categories`)).body.items.map((c: { id: string }) => c.id)).not.toContain('garden-and-outdoor');
    await api().patch(`${P}/admin/categories/${cat.id}`).set(bearer(admin)).send({ active: true }).expect(200);
    expect(await prisma.auditLog.count({ where: { action: 'category.update', entityId: cat.id } })).toBe(2);
  });

  it('lists the 14 starting categories with live counts and unlimited subcategories', async () => {
    const res = await api().get(`${P}/categories`);
    expect(res.body.items).toHaveLength(14);
    const electronics = res.body.items.find((c: { id: string }) => c.id === 'electronics');
    expect(electronics.productCount).toBe(3);
    expect(electronics.commissionRate).toBe(0.06);
    // Admin can add a third level.
    const admin = await login(ACCOUNTS.marketplace);
    const audio = await prisma.category.findUniqueOrThrow({ where: { slug: 'audio' } });
    const sub = await api().post(`${P}/admin/categories`).set(bearer(admin)).send({ name: 'Over-ear Headphones', parentId: audio.id });
    expect(sub.status).toBe(201);
    const cat = await api().get(`${P}/categories/over-ear-headphones`);
    expect(cat.body.breadcrumb.map((b: { id: string }) => b.id)).toEqual(['electronics', 'audio', 'over-ear-headphones']);
  });

  it('a vendor sees its own draft and pending products, customers do not', async () => {
    const vendor = await login(ACCOUNTS.vendor);
    const own = await api().get(`${P}/vendor/products`).set(bearer(vendor));
    const statuses = own.body.items.map((p: { status: string }) => p.status);
    expect(statuses).toEqual(expect.arrayContaining(['Published', 'Pending review', 'Draft']));
  });
});
