import { ACCOUNTS, P, PDF, PNG, api, bearer, login } from './helpers';
import { prisma } from '../src/lib/prisma';

const application = {
  entityType: 'company',
  legalName: 'Test Traders (Pty) Ltd',
  storeName: 'Test Traders',
  registrationNo: '2022/123456/07',
  ownerName: 'Zanele Owner',
  contactName: 'Zanele Contact',
  email: 'apply@testtraders.test',
  phone: '082 555 0123',
  category: 'electronics',
  addressLine1: '5 Long Street',
  city: 'Cape Town',
  province: 'Western Cape',
  postalCode: '8001',
  bankName: 'FNB',
  accountHolder: 'Test Traders (Pty) Ltd',
  accountType: 'Business cheque',
  accountNo: '62812345678',
  branchCode: '250655',
  vatRegistered: false,
  password: 'Vendor1234',
  acceptTerms: true,
};

function apply(data: object, docs: string[] = ['id', 'address', 'bank', 'cipc']) {
  let req = api().post(`${P}/vendor-applications`).field('data', JSON.stringify(data));
  for (const d of docs) req = req.attach(d, PDF, { filename: `${d}.pdf`, contentType: 'application/pdf' });
  return req;
}

const product = {
  name: 'Test Bluetooth Earbuds',
  brand: 'Testbrand',
  categoryId: 'electronics',
  subcategoryId: 'audio',
  sku: 'TT-EAR-001',
  barcode: '6001234567890',
  description: 'True wireless earbuds with a charging case, 24 hours of playback and splash resistance.',
  price: 899,
  discountPrice: 749,
  stockQuantity: 50,
  weightKg: 0.2,
  images: [] as string[],
  variants: [{ name: 'Colour', options: ['Black', 'White'] }],
  publish: true,
};

describe('vendor registration and approval', () => {
  let admin: string;
  let finance: string;
  let vendorToken: string;
  let vendorId: string;

  beforeAll(async () => {
    admin = await login(ACCOUNTS.marketplace);
    finance = await login(ACCOUNTS.finance);
  });

  it('refuses an application without the required documents', async () => {
    const res = await apply(application, ['id']);
    expect(res.status).toBe(422);
    expect(Object.keys(res.body.error.details.fields)).toEqual(expect.arrayContaining(['address', 'bank', 'cipc']));
  });

  it('validates South African business details', async () => {
    const res = await apply({ ...application, registrationNo: '123', vatRegistered: true, vatNo: '999' });
    expect(res.status).toBe(422);
    expect(res.body.error.details.fields.registrationNo).toBeTruthy();
    expect(res.body.error.details.fields.vatNo).toBeTruthy();
  });

  it('creates a pending vendor with encrypted bank details and private documents', async () => {
    const res = await apply(application);
    expect(res.status).toBe(201);
    expect(res.body.applicationId).toMatch(/^VND-\d{4}-\d{5}$/);
    expect(res.body.user.roles).toContain('VENDOR');
    vendorToken = res.body.token;
    const v = await prisma.vendor.findFirstOrThrow({ where: { email: application.email }, include: { bankAccount: true, documents: true } });
    vendorId = v.id;
    expect(v.status).toBe('PENDING');
    expect(v.bankAccount!.verified).toBe(false);
    expect(v.bankAccount!.accountNumberEncrypted).not.toContain('62812345678');
    expect(v.bankAccount!.accountLast4).toBe('5678');
    expect(v.documents.map((d) => d.type).sort()).toEqual(['address', 'bank', 'cipc', 'id']);
    expect(v.documents.every((d) => d.storageKey.startsWith('private/'))).toBe(true);
  });

  it('a pending vendor cannot list products and is not visible to customers', async () => {
    const res = await api().post(`${P}/vendor/products`).set(bearer(vendorToken)).send(product);
    expect(res.status).toBe(403);
    expect((await api().get(`${P}/vendors/test-traders`)).status).toBe(404);
  });

  it('rejecting needs a reason; approving is audited with before and after', async () => {
    expect((await api().post(`${P}/admin/vendors/${vendorId}/reject`).set(bearer(admin)).send({})).status).toBe(422);
    const res = await api().post(`${P}/admin/vendors/${vendorId}/approve`).set(bearer(admin)).send({});
    expect(res.status).toBe(200);
    expect(res.body.statusCode).toBe('APPROVED');
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'vendor.approve', entityId: vendorId } });
    expect(log.actorEmail).toBe(ACCOUNTS.marketplace);
    expect(log.before).toMatchObject({ status: 'PENDING' });
    expect(log.after).toMatchObject({ status: 'APPROVED' });
    // Approving twice is refused.
    expect((await api().post(`${P}/admin/vendors/${vendorId}/approve`).set(bearer(admin)).send({})).status).toBe(409);
  });

  it('only finance verifies bank accounts, and a bank change clears the flag', async () => {
    expect((await api().patch(`${P}/admin/vendors/${vendorId}/bank-verification`).set(bearer(admin)).send({ verified: true })).status).toBe(403);
    const ok = await api().patch(`${P}/admin/vendors/${vendorId}/bank-verification`).set(bearer(finance)).send({ verified: true });
    expect(ok.body.bank.verified).toBe(true);
    const changed = await api().put(`${P}/vendor/bank`).set(bearer(vendorToken)).send({ bankName: 'Absa', accountHolder: 'Test Traders', accountType: 'Current', accountNo: '4071234567', branchCode: '632005' });
    expect(changed.status).toBe(200);
    expect(changed.body.profile.bank.verified).toBe(false);
  });

  it('an approved vendor adds a product, which goes live after admin review', async () => {
    const upload = await api().post(`${P}/vendor/uploads/images`).set(bearer(vendorToken)).attach('files', PNG, { filename: 'earbuds.png', contentType: 'image/png' });
    expect(upload.status).toBe(201);
    const url = upload.body.items[0].url as string;
    const created = await api().post(`${P}/vendor/products`).set(bearer(vendorToken)).send({ ...product, images: [url] });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('Pending review');
    expect(created.body.variants).toEqual([{ name: 'Colour', options: ['Black', 'White'] }]);
    const slug = created.body.id;

    expect((await api().get(`${P}/products/${slug}`)).status).toBe(404);
    expect((await api().get(`${P}/products?q=earbuds`)).body.total).toBe(0);

    expect((await api().patch(`${P}/admin/products/${slug}`).set(bearer(admin)).send({ action: 'reject' })).status).toBe(422);
    await api().patch(`${P}/admin/products/${slug}`).set(bearer(admin)).send({ action: 'approve' }).expect(200);

    const search = await api().get(`${P}/products?q=bluetooth earbuds`);
    expect(search.body.total).toBe(1);
    expect(search.body.items[0]).toMatchObject({ id: slug, vendorName: 'Test Traders', price: 749, compareAt: 899 });
    expect(await prisma.auditLog.count({ where: { action: 'product.approve' } })).toBeGreaterThan(0);
  });

  it('rejects photos that were not uploaded through Martify', async () => {
    const res = await api().post(`${P}/vendor/products`).set(bearer(vendorToken)).send({ ...product, sku: 'TT-EAR-002', images: ['https://evil.example/x.jpg'] });
    expect(res.status).toBe(422);
  });

  it('suspending a vendor hides all its products', async () => {
    const before = (await api().get(`${P}/products?vendor=test-traders`)).body.total;
    expect(before).toBe(1);
    await api().post(`${P}/admin/vendors/${vendorId}/suspend`).set(bearer(admin)).send({ reason: 'Test suspension' }).expect(200);
    expect((await api().get(`${P}/products?vendor=test-traders`)).body.total).toBe(0);
  });
});
