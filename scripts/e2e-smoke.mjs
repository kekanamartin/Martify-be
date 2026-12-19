/**
 * End-to-end smoke check against a running local stack (no test framework needed):
 *   Module 1: vendor applies → admin approves → vendor adds a product → admin approves it →
 *   a customer finds it by search → every role is limited to what it may see.
 *   Module 2: three-vendor cart → one master order and three sub-orders → mock PayFast payment
 *   confirmed only by the server ITN → invoices → vendors see only their own parcels → a failed
 *   payment releases stock → public tracking.
 *
 *   node scripts/e2e-smoke.mjs [baseUrl]        default http://localhost:5173/api/v1 (through the Vite proxy)
 *
 * Needs DEV_OUTBOX=true and PAYFAST_MODE=mock on the API (reads the emailed 2FA codes, uses the
 * mock payment page) and the seed data.
 */
const BASE = process.argv[2] ?? 'http://localhost:5173/api/v1';
const PASSWORD = 'Martify#Test2026';
const stamp = Date.now().toString(36);
let failures = 0;

function check(ok, label) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures += 1;
}

async function call(method, path, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers, body: form ?? (body ? JSON.stringify(body) : undefined) });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data };
}

async function login(email, password = PASSWORD) {
  const r = await call('POST', '/auth/login', { body: { email, password } });
  if (!r.data?.twoFactorRequired) return r.data?.token;
  const outbox = await call('GET', `/dev/outbox?to=${encodeURIComponent(email)}`);
  const code = /\b(\d{6})\b/.exec(outbox.data.items.find((m) => m.channel === 'email').text)[1];
  const done = await call('POST', '/auth/login/2fa', { body: { challengeToken: r.data.challengeToken, code } });
  return done.data?.token;
}

const pdf = () => new Blob(['%PDF-1.4\n%%EOF'], { type: 'application/pdf' });
const png = () => new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5a40000000049454e44ae426082', 'hex')], { type: 'image/png' });

// 1. A new vendor applies (multi-step form submitted with documents).
const email = `smoke.vendor.${stamp}@example.test`;
const storeName = `Smoke Test Traders ${stamp}`;
const form = new FormData();
form.append('data', JSON.stringify({
  entityType: 'company', legalName: `${storeName} (Pty) Ltd`, storeName, registrationNo: '2023/654321/07', ownerName: 'Sam Owner', contactName: 'Sam Contact',
  email, phone: `082${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`, category: 'electronics', addressLine1: '10 Main Road', city: 'Pretoria', province: 'Gauteng', postalCode: '0002',
  bankName: 'FNB', accountHolder: storeName, accountType: 'Business cheque', accountNo: '62899990000', branchCode: '250655', vatRegistered: false, password: 'Vendor12345', acceptTerms: true,
}));
for (const t of ['id', 'address', 'bank', 'cipc']) form.append(t, pdf(), `${t}.pdf`);
const app = await call('POST', '/vendor-applications', { form });
check(app.status === 201 && app.data.status === 'Pending review', `vendor applies (${app.data?.applicationId ?? app.status})`);
const vendorToken = app.data?.token;

const early = await call('POST', '/vendor/products', { token: vendorToken, body: {} });
check(early.status === 403, 'pending vendor cannot add products');

// 2. Marketplace admin approves (staff 2FA by emailed code).
const admin = await login('marketplace.admin@martify.test');
check(Boolean(admin), 'marketplace admin signs in with 2FA');
const list = await call('GET', '/admin/vendors?status=PENDING', { token: admin });
const pending = list.data.items.find((v) => v.storeName === storeName);
check(Boolean(pending), 'application is in the admin queue');
const approved = await call('POST', `/admin/vendors/${pending.uuid}/approve`, { token: admin, body: {} });
check(approved.data?.statusCode === 'APPROVED', 'admin approves the vendor');

// 3. Vendor adds a product with a photo.
const up = new FormData();
up.append('files', png(), 'photo.png');
const img = await call('POST', '/vendor/uploads/images', { token: vendorToken, form: up });
check(img.status === 201, 'vendor uploads a product photo');
const name = `Smoke Solar Lantern ${stamp}`;
const prod = await call('POST', '/vendor/products', {
  token: vendorToken,
  body: { name, brand: 'SmokeBrand', categoryId: 'electronics', subcategoryId: 'accessories', sku: `SMK-${stamp}`, description: 'A rechargeable solar lantern for load-shedding, with a USB port and 12 hours of light.', price: 499, discountPrice: 399, stockQuantity: 25, weightKg: 0.8, images: [img.data.items[0].url], publish: true },
});
check(prod.status === 201 && prod.data.status === 'Pending review', 'vendor submits the product for review');
const hidden = await call('GET', `/products?q=${encodeURIComponent(name)}`);
check(hidden.data.total === 0, 'product is hidden until reviewed');
const ok = await call('PATCH', `/admin/products/${prod.data.uuid}`, { token: admin, body: { action: 'approve' } });
check(ok.status === 200, 'admin approves the product');

// 4. A customer finds it by search.
const customer = await login('customer@martify.test');
const found = await call('GET', `/products?q=solar lantern ${stamp}`, { token: customer });
check(found.data.total === 1 && found.data.items[0].price === 399, 'customer finds the product by search');
const detail = await call('GET', `/products/${found.data.items[0].id}`);
check(detail.status === 200 && detail.data.vendor.name === storeName, 'customer opens the product page');

// 5. Every role sees only what it may.
const tokens = {
  super: await login('superadmin@martify.test'),
  finance: await login('finance.admin@martify.test'),
  warehouse: await login('warehouse.gp@martify.test'),
  dc: await login('dc.gp@martify.test'),
  retail: await login('retailpoint.rosebank@martify.test'),
  driver: await login('driver@martify.test'),
  otherVendor: await login('vendor.ubuntu@martify.test'),
  customer,
  marketplace: admin,
  vendor: vendorToken,
};
const matrix = [
  ['super', '/admin/audit-logs', 200], ['marketplace', '/admin/audit-logs', 403], ['finance', '/admin/audit-logs', 403],
  ['super', '/admin/staff', 200], ['marketplace', '/admin/staff', 403],
  ['finance', '/admin/settings', 200], ['marketplace', '/admin/products', 200], ['finance', '/admin/products', 403],
  ['warehouse', '/ops/warehouse', 200], ['warehouse', '/ops/dc', 403], ['warehouse', '/admin/vendors', 403],
  ['dc', '/ops/dc', 200], ['dc', '/ops/retail-point', 403],
  ['retail', '/ops/retail-point', 200], ['retail', '/vendor/products', 403],
  ['driver', '/ops/delivery', 200], ['driver', '/admin/dashboard', 403],
  ['vendor', '/vendor/products', 200], ['vendor', '/admin/vendors', 403], ['vendor', '/account/addresses', 403],
  ['customer', '/account/addresses', 200], ['customer', '/vendor/me', 403], ['customer', '/admin/dashboard', 403],
];
for (const [who, path, expected] of matrix) {
  const r = await call('GET', path, { token: tokens[who] });
  check(r.status === expected, `${who.padEnd(11)} GET ${path} → ${r.status} (expected ${expected})`);
}
const cross = await call('GET', `/vendor/products/${prod.data.id}`, { token: tokens.otherVendor });
check(cross.status === 404, "another vendor cannot open this vendor's product");
const settingByMarketplace = await call('PUT', '/admin/settings', { token: admin, body: { values: { 'delivery.free_threshold': 1 } } });
check(settingByMarketplace.status === 403, 'marketplace admin cannot change money rules');
const log = await call('GET', `/admin/audit-logs?q=vendor.approve`, { token: tokens.super });
check(log.data.items.some((l) => l.entityId === pending.uuid && l.before?.status === 'PENDING' && l.after?.status === 'APPROVED'), 'vendor approval is in the audit log with before/after');

// ───────────── Module 2: cart, checkout, payment, orders
const karoo = await login('vendor.karoo@martify.test');
const coastal = await login('vendor.coastal@martify.test');
const ubuntu = tokens.otherVendor;
const payWith = async (reference, outcome) => {
  const res = await fetch(`${BASE}/dev/payfast/complete`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ m_payment_id: reference, outcome }) });
  return res.status;
};
const fill = async (items) => {
  await call('DELETE', '/cart', { token: customer });
  for (const it of items) await call('POST', '/cart/items', { token: customer, body: it });
};

await fill([{ productId: 'fluted-stoneware-vase', quantity: 1 }, { productId: 'rooibos-linen-tea-towels-3', quantity: 1 }, { productId: 'mop-and-bucket-set', quantity: 1 }]);
const cart = await call('GET', '/cart', { token: customer });
check(cart.status === 200 && cart.data.parcels.length === 3 && cart.data.canCheckout, `cart has three vendor parcels (total R${cart.data?.total})`);
const addresses = await call('GET', '/account/addresses', { token: customer });
const addressId = addresses.data.items[0].id;
const placed = await call('POST', '/checkout', { token: customer, body: { deliveryMethod: 'HOME_DELIVERY', addressId, acceptTerms: true } });
check(placed.status === 201 && placed.data.order.parcels.length === 3, `checkout makes one order with three sub-orders (${placed.data?.order?.orderNumber ?? placed.status})`);
check(placed.data?.order?.total === cart.data.total, 'order total equals the server cart total');
const orderNumber = placed.data.order.orderNumber;
const unpaid = await call('GET', `/account/orders/${orderNumber}/payment-status`, { token: customer });
check(unpaid.data.paymentState === 'UNPAID', 'order stays unpaid until PayFast notifies the server');
check((await payWith(placed.data.payment.reference, 'COMPLETE')) === 303, 'mock PayFast page sends the ITN and returns the browser');
const paid = await call('GET', `/account/orders/${orderNumber}`, { token: customer });
check(paid.data.paymentState === 'PAID' && paid.data.parcels.every((p) => p.status === 'AWAITING_VENDOR_PROCESSING'), 'server-verified ITN marks the order paid');
check(paid.data.parcels.every((p) => p.invoice?.invoiceNumber), 'one invoice per parcel is issued');
const karooParcel = paid.data.parcels.find((p) => p.vendor.id === 'karoo-craft-co');
const pdfRes = await fetch(`${BASE}/account/invoices/${karooParcel.invoice.id}/pdf`, { headers: { Authorization: `Bearer ${customer}` } });
check(pdfRes.status === 200 && (await pdfRes.text()).startsWith('%PDF-'), 'customer downloads an invoice PDF');

for (const [who, token, slug] of [['karoo', karoo, 'karoo-craft-co'], ['coastal', coastal, 'coastal-office-supply'], ['ubuntu', ubuntu, 'ubuntu-home-and-tech']]) {
  const mine = await call('GET', '/vendor/orders?view=to_process', { token });
  const parcel = paid.data.parcels.find((p) => p.vendor.id === slug);
  const foreign = mine.data.items.some((s) => paid.data.parcels.some((p) => p.id === s.id && p.vendor.id !== slug));
  check(mine.data.items.some((s) => s.id === parcel.id) && !foreign, `${who} sees its own parcel and no other vendor's`);
}
const otherParcel = paid.data.parcels.find((p) => p.vendor.id === 'ubuntu-home-and-tech');
check((await call('GET', `/vendor/orders/${otherParcel.id}`, { token: karoo })).status === 404, "a vendor cannot open another vendor's sub-order");
const moved = await call('POST', `/vendor/orders/${karooParcel.id}/status`, { token: karoo, body: { status: 'PROCESSING', reason: 'Packing' } });
check(moved.status === 200 && moved.data.history.at(-1).status === 'PROCESSING' && moved.data.history.at(-1).at, 'vendor status change is saved with its time');
const skip = await call('POST', `/vendor/orders/${karooParcel.id}/status`, { token: karoo, body: { status: 'DELIVERED' } });
check(skip.status === 403, 'vendor cannot skip to an invalid status');

const avail = async () => (await call('POST', '/cart/preview', { body: { items: [{ productId: 'packing-tape-6-rolls', quantity: 1 }] } })).data.items[0].available;
const before = await avail();
await fill([{ productId: 'packing-tape-6-rolls', quantity: 1 }]);
const failing = await call('POST', '/checkout', { token: customer, body: { deliveryMethod: 'RETAIL_POINT', retailPointId: 'RP-GP-0001', acceptTerms: true } });
check(failing.status === 201 && (await avail()) === before - 1, 'checkout reserves warehouse stock (Retail Point collection)');
await payWith(failing.data.payment.reference, 'FAILED');
const failed = await call('GET', `/account/orders/${failing.data.order.orderNumber}/payment-status`, { token: customer });
check(failed.data.paymentState === 'FAILED' && (await avail()) === before, 'a failed payment releases the reserved stock');

const tracked = await call('POST', '/track', { body: { orderNumber, email: 'customer@martify.test' } });
check(tracked.status === 200 && tracked.data.parcels.length === 3, 'public tracking works with order number and email');
check((await call('POST', '/track', { body: { orderNumber, email: 'nobody@example.test' } })).status === 404, 'tracking with the wrong email is refused');
const adminOrders = await call('GET', `/admin/orders?q=${orderNumber}`, { token: admin });
check(adminOrders.data.items.length === 1, 'admin finds the order');
check((await call('GET', '/admin/orders', { token: customer })).status === 403, 'customer cannot open admin orders');

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
