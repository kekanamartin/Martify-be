import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler, num, pageOf } from '../../lib/http';
import { computeTotals } from './pricing';
import { validate } from '../../middleware/validate';
import { checkoutLimiter, couponLimiter, trackingLimiter } from '../../middleware/rate-limit';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { searchProducts } from '../catalogue/service';
import { normaliseIp } from './payfast';
import { handleItn } from './payments';
import { buildLines, cartItemsFor, loadPricingRules, placeOrder, quote, quoteView, type CartRequestItem } from './checkout';
import { buildRedirect } from './payfast';
import { walletForCheckout } from '../finance/wallets';
import { prepareRetry } from './orders';
import { PROMOTION_TYPE_LABEL, PROMOTION_TYPE_SLUG, livePromotionWhere, promotionTypeFromSlug } from './promotions-service';
import { labelFor } from './status';
import { customerFor, newPaymentReference, productWhere, actorFrom, wasPaid } from './common';
import { orderDetailView, orderInclude } from './views';

const self = perm('account.self');
const qty = z.coerce.number().int().min(1, 'At least 1.').max(999);
const itemSchema = z.object({ productId: z.string().trim().min(1).max(120), variantId: z.string().uuid().nullish(), quantity: qty });
const methodSchema = z.enum(['HOME_DELIVERY', 'RETAIL_POINT']);

// ═════════════════════════════ public storefront: promotions, Retail Points, guest cart, reviews, tracking, PayFast ITN
export const shopPublic = secureRouter('');

const promoSlugs = Object.values(PROMOTION_TYPE_SLUG) as [string, ...string[]];

/** Live promotions with their products (Today's Deals, One Day Only, Special Offers). */
shopPublic.get('/promotions', 'public', validate(z.object({ type: z.enum(promoSlugs).optional() }), 'query'), asyncHandler(async (req, res) => {
  const type = req.query.type ? promotionTypeFromSlug(String(req.query.type)) : undefined;
  const now = new Date();
  const promos = await prisma.promotion.findMany({
    where: { ...livePromotionWhere(now), ...(type ? { type } : {}), OR: [{ vendorId: null }, { vendor: { status: 'APPROVED' } }] },
    include: { items: { include: { product: { select: { slug: true } } } } },
    orderBy: [{ endsAt: 'asc' }],
  });
  const slugs = [...new Set(promos.flatMap((p) => p.items.map((i) => i.product.slug)))];
  const cards = slugs.length ? (await searchProducts({ ids: slugs, page: 1, pageSize: 100 })).items : [];
  const bySlug = new Map(cards.map((c) => [c.id, c]));
  res.json({
    items: promos.map((p) => ({
      id: p.id,
      type: p.type,
      slug: PROMOTION_TYPE_SLUG[p.type],
      typeLabel: PROMOTION_TYPE_LABEL[p.type],
      title: p.title,
      description: p.description,
      startsAt: p.startsAt.toISOString(),
      endsAt: p.endsAt.toISOString(),
      products: p.items
        .map((i) => {
          const card = bySlug.get(i.product.slug);
          if (!card) return null;
          return { ...card, promoPrice: num(i.promoPrice), stockLimit: i.stockLimit, sold: i.soldCount, remaining: i.stockLimit == null ? null : Math.max(0, i.stockLimit - i.soldCount) };
        })
        .filter(Boolean),
    })),
  });
}));

const rpQuery = z.object({ province: z.string().max(40).optional(), q: z.string().max(80).optional() });

/** Active Retail Points for the locator and checkout. */
shopPublic.get('/retail-points', 'public', validate(rpQuery, 'query'), asyncHandler(async (req, res) => {
  const { province, q } = req.query as z.infer<typeof rpQuery>;
  const rows = await prisma.retailPoint.findMany({
    where: {
      active: true,
      ...(province ? { province: { OR: [{ name: { equals: province, mode: 'insensitive' } }, { code: province.toUpperCase() }] } } : {}),
      ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { city: { contains: q, mode: 'insensitive' } }, { suburb: { contains: q, mode: 'insensitive' } }, { postalCode: q }] } : {}),
    },
    include: { province: true },
    orderBy: [{ province: { name: 'asc' } }, { city: 'asc' }, { name: 'asc' }],
  });
  res.json({ items: rows.map(retailPointPublic) });
}));

shopPublic.get('/retail-points/:code', 'public', asyncHandler(async (req, res) => {
  const rp = await prisma.retailPoint.findFirst({ where: { code: String(req.params.code).toUpperCase(), active: true }, include: { province: true } });
  if (!rp) throw notFound('Retail Point');
  res.json(retailPointPublic(rp));
}));

export function retailPointPublic(rp: { id: string; code: string; name: string; address: string; suburb: string | null; city: string; postalCode: string | null; phone: string | null; openingHours: string | null; latitude: unknown; longitude: unknown; active: boolean; province: { code: string; name: string } }) {
  return {
    id: rp.id, code: rp.code, name: rp.name, address: rp.address, suburb: rp.suburb, city: rp.city, postalCode: rp.postalCode,
    province: rp.province.name, provinceCode: rp.province.code, phone: rp.phone, openingHours: rp.openingHours,
    latitude: num(rp.latitude), longitude: num(rp.longitude), active: rp.active,
  };
}

/** Prices a guest cart kept in the browser (no sign-in): today's prices, promotions and stock. */
shopPublic.post('/cart/preview', 'public', validate(z.object({ items: z.array(itemSchema).max(100), deliveryMethod: methodSchema.default('HOME_DELIVERY') })), asyncHandler(async (req, res) => {
  const rules = await loadPricingRules();
  const lines = await buildLines(req.body.items as CartRequestItem[], rules);
  const totals = computeTotals(lines.filter((l) => !l.problem).map((l) => l.input), req.body.deliveryMethod, rules, null);
  res.json(quoteView({ lines, totals, coupon: null, rules }, req.body.deliveryMethod));
}));

const reviewQuery = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(10) });

/** Published reviews of a product (verified buyers only). */
shopPublic.get('/products/:id/reviews', 'public', validate(reviewQuery, 'query'), asyncHandler(async (req, res) => {
  const { page, pageSize } = req.query as unknown as z.infer<typeof reviewQuery>;
  const product = await prisma.product.findFirst({ where: productWhere(String(req.params.id)), select: { id: true, ratingAvg: true, reviewCount: true } });
  if (!product) throw notFound('Product');
  const where = { productId: product.id, status: 'PUBLISHED' as const };
  const [total, rows, dist] = await Promise.all([
    prisma.productReview.count({ where }),
    prisma.productReview.findMany({ where, include: { user: { select: { firstName: true, lastName: true } } }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.productReview.groupBy({ by: ['rating'], where, _count: true }),
  ]);
  res.json({
    ...pageOf(rows.map((r) => ({ id: r.id, rating: r.rating, title: r.title, body: r.body, author: `${r.user.firstName} ${r.user.lastName[0] ?? ''}.`.trim(), verifiedBuyer: true, createdAt: r.createdAt.toISOString() })), total, page, pageSize),
    summary: { rating: total > 0 ? Math.round((dist.reduce((n, d) => n + d.rating * d._count, 0) / total) * 100) / 100 : null, reviewCount: total, distribution: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, dist.find((d) => d.rating === n)?._count ?? 0])) },
  });
}));

const trackSchema = z.object({ orderNumber: z.string().trim().min(5, 'Enter your order or tracking number.').max(40), email: z.string().trim().toLowerCase().email('Enter the email used for the order.') });

/** Public tracking by order number (or parcel tracking number) and email, no sign-in. Shows no address or payment details. */
shopPublic.post('/track', 'public', trackingLimiter, validate(trackSchema), asyncHandler(async (req, res) => {
  const { orderNumber, email } = req.body as z.infer<typeof trackSchema>;
  const key = orderNumber.toUpperCase();
  const order = await prisma.order.findFirst({
    where: { email: { equals: email, mode: 'insensitive' }, OR: [{ orderNumber: key }, { subOrders: { some: { OR: [{ trackingNumber: key }, { subOrderNumber: key }] } } }] },
    include: {
      retailPoint: { select: { name: true, city: true, address: true, openingHours: true } },
      subOrders: { orderBy: { subOrderNumber: 'asc' }, include: { vendor: { select: { businessName: true } }, items: { select: { name: true, quantity: true, cancelledQty: true, imageUrl: true } }, history: { orderBy: { createdAt: 'asc' } }, events: { where: { visible: true }, orderBy: { createdAt: 'asc' } } } },
    },
  });
  // Same answer whether the number or the email is wrong, so neither can be guessed.
  if (!order) throw notFound('Order with this number and email');
  const addr = order.shippingAddress as { city?: string; province?: string } | null;
  res.json({
    orderNumber: order.orderNumber,
    status: order.status,
    statusLabel: labelFor(order.status, order.subOrders.length > 0 && order.subOrders.every((x) => x.fulfilment === "WAREHOUSE") ? 'WAREHOUSE' : 'VENDOR'),
    placedAt: order.createdAt.toISOString(),
    deliveryMethod: order.deliveryMethod,
    destination: order.deliveryMethod === 'RETAIL_POINT' ? { retailPoint: order.retailPoint } : { city: addr?.city ?? null, province: addr?.province ?? null },
    parcels: order.subOrders.map((s) => ({
      subOrderNumber: s.subOrderNumber,
      vendorName: s.vendor.businessName,
      trackingNumber: s.trackingNumber,
      status: s.status,
      statusLabel: labelFor(s.status, s.fulfilment),
      items: s.items.map((i) => ({ name: i.name, quantity: i.quantity - i.cancelledQty, image: i.imageUrl })),
      timeline: s.history.map((h) => ({ status: h.toStatus, label: labelFor(h.toStatus, s.fulfilment), at: h.createdAt.toISOString() })),
      // Every scan, with public wording only (no staff, driver or customer details).
      events: s.events.map((e) => ({ type: e.type, message: e.message, location: e.location, at: e.createdAt.toISOString() })),
    })),
  });
}));

/**
 * PayFast ITN (server-to-server). Public by design: PayFast cannot sign in. Every check is in
 * handleItn(); this is the only place an order becomes paid.
 */
shopPublic.post('/payments/payfast/itn', 'public', asyncHandler(async (req, res) => {
  const raw = (req as unknown as { rawBody?: string }).rawBody ?? '';
  const pairs = [...new URLSearchParams(raw).entries()] as [string, string][];
  if (!pairs.length) throw unprocessable('Empty notification.');
  const result = await handleItn(pairs, { sourceIp: normaliseIp(req.ip) });
  res.status(result.httpStatus).type('text/plain').send(result.ok ? 'OK' : 'REJECTED');
}));

// ═════════════════════════════ signed-in customer: cart
export const cartRoutes = secureRouter('/cart');

async function cartView(customerId: string, method: 'HOME_DELIVERY' | 'RETAIL_POINT' = 'HOME_DELIVERY', couponCode?: string) {
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
  const items = await cartItemsFor(customerId);
  const cart = await prisma.cart.findUnique({ where: { customerId }, include: { items: true } });
  const qt = await quote(customer, items, { deliveryMethod: method, couponCode: couponCode || null });
  const v = quoteView(qt, method);
  // Attach the cart line ids so the browser can update or remove a line.
  const lineId = (productUuid: string, variantId: string | null) => cart?.items.find((i) => i.productId === productUuid && i.variantId === variantId)?.id ?? null;
  return { ...v, items: v.items.map((i) => ({ ...i, id: lineId(i.productUuid, i.variantId) })) };
}

async function getCart(customerId: string) {
  return prisma.cart.upsert({ where: { customerId }, update: {}, create: { customerId } });
}

async function resolveItem(productId: string, variantId?: string | null) {
  const p = await prisma.product.findFirst({ where: productWhere(productId), include: { variants: { where: { active: true } }, vendor: { select: { status: true } } } });
  if (!p || p.status !== 'PUBLISHED' || p.vendor.status !== 'APPROVED') throw notFound('Product');
  if (variantId && !p.variants.some((v) => v.id === variantId)) throw unprocessable('Choose one of the available options.', { fields: { variantId: 'Not an option of this product.' } });
  if (!variantId && p.variants.length) throw unprocessable('Choose an option for this product.', { fields: { variantId: 'Required.' } });
  return { productId: p.id, variantId: variantId ?? null };
}

async function addToCart(cartId: string, productUuid: string, variantId: string | null, quantity: number, mode: 'add' | 'max' = 'add') {
  const rules = await loadPricingRules();
  const existing = await prisma.cartItem.findFirst({ where: { cartId, productId: productUuid, variantId } });
  const next = Math.min(rules.maxQtyPerLine, mode === 'add' ? (existing?.quantity ?? 0) + quantity : Math.max(existing?.quantity ?? 0, quantity));
  if (existing) await prisma.cartItem.update({ where: { id: existing.id }, data: { quantity: next } });
  else await prisma.cartItem.create({ data: { cartId, productId: productUuid, variantId, quantity: next } });
}

const cartQuery = z.object({ deliveryMethod: methodSchema.default('HOME_DELIVERY'), coupon: z.string().trim().max(40).optional() });

cartRoutes.get('', self, validate(cartQuery, 'query'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const q = req.query as unknown as z.infer<typeof cartQuery>;
  res.json(await cartView(c.id, q.deliveryMethod, q.coupon));
}));

cartRoutes.post('/items', self, validate(itemSchema), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const cart = await getCart(c.id);
  const it = await resolveItem(req.body.productId, req.body.variantId);
  await addToCart(cart.id, it.productId, it.variantId, req.body.quantity);
  res.status(201).json(await cartView(c.id));
}));

const patchItem = z.object({ quantity: z.coerce.number().int().min(0).max(999).optional(), variantId: z.string().uuid().optional() })
  .refine((b) => b.quantity !== undefined || b.variantId !== undefined, { message: 'Send a quantity or an option.' });

cartRoutes.patch('/items/:id', self, validate(z.object({ id: z.string().uuid() }), 'params'), validate(patchItem), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const cart = await getCart(c.id);
  const line = await prisma.cartItem.findFirst({ where: { id: String(req.params.id), cartId: cart.id } });
  if (!line) throw notFound('Cart item');
  const rules = await loadPricingRules();
  if (req.body.variantId !== undefined) {
    // Change the option of a line. If the cart already has that option the quantities are added together.
    const product = await prisma.product.findUniqueOrThrow({ where: { id: line.productId }, include: { variants: true } });
    if (!product.variants.some((v) => v.id === req.body.variantId && v.active)) throw unprocessable('Choose one of the available options.', { fields: { variantId: 'Not an option of this product.' } });
    const same = await prisma.cartItem.findFirst({ where: { cartId: cart.id, productId: line.productId, variantId: req.body.variantId, NOT: { id: line.id } } });
    const quantity = Math.min(rules.maxQtyPerLine, (req.body.quantity ?? line.quantity) + (same?.quantity ?? 0));
    await prisma.$transaction([
      ...(same ? [prisma.cartItem.delete({ where: { id: same.id } })] : []),
      prisma.cartItem.update({ where: { id: line.id }, data: { variantId: req.body.variantId, quantity } }),
    ]);
    return void res.json(await cartView(c.id));
  }
  if (req.body.quantity === 0) await prisma.cartItem.delete({ where: { id: line.id } });
  else await prisma.cartItem.update({ where: { id: line.id }, data: { quantity: Math.min(rules.maxQtyPerLine, req.body.quantity) } });
  res.json(await cartView(c.id));
}));

cartRoutes.delete('/items/:id', self, validate(z.object({ id: z.string().uuid() }), 'params'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const cart = await getCart(c.id);
  const { count } = await prisma.cartItem.deleteMany({ where: { id: String(req.params.id), cartId: cart.id } });
  if (!count) throw notFound('Cart item');
  res.json(await cartView(c.id));
}));

cartRoutes.delete('', self, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  await prisma.cartItem.deleteMany({ where: { cart: { customerId: c.id } } });
  res.json(await cartView(c.id));
}));

/**
 * Merges the guest cart from the browser into the account cart at sign-in. For a product in
 * both, the larger quantity is kept (so signing in twice never doubles quantities). Unknown or
 * unavailable products are skipped and listed.
 */
cartRoutes.post('/merge', self, validate(z.object({ items: z.array(itemSchema).max(100) })), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const cart = await getCart(c.id);
  const skipped: { productId: string; message: string }[] = [];
  for (const it of req.body.items as CartRequestItem[]) {
    try {
      const r = await resolveItem(it.productId, it.variantId);
      await addToCart(cart.id, r.productId, r.variantId, it.quantity, 'max');
    } catch (err) {
      skipped.push({ productId: it.productId, message: (err as Error).message });
    }
  }
  res.json({ ...(await cartView(c.id)), skipped });
}));

// ═════════════════════════════ wishlist
export const wishlistRoutes = secureRouter('/wishlist');

async function wishlistView(customerId: string) {
  const rows = await prisma.wishlistItem.findMany({ where: { customerId }, include: { product: { select: { slug: true } } }, orderBy: { createdAt: 'desc' } });
  const cards = rows.length ? (await searchProducts({ ids: rows.map((r) => r.product.slug), page: 1, pageSize: 100 })).items : [];
  const bySlug = new Map(cards.map((c) => [c.id, c]));
  return {
    count: rows.length,
    ids: rows.map((r) => r.product.slug),
    // Products that are no longer for sale stay in the list with available: false.
    items: rows.map((r) => ({ productId: r.product.slug, addedAt: r.createdAt.toISOString(), available: bySlug.has(r.product.slug), product: bySlug.get(r.product.slug) ?? null })),
  };
}

wishlistRoutes.get('', self, asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  res.json(await wishlistView(c.id));
}));

wishlistRoutes.put('/:productId', self, validate(z.object({ productId: z.string().min(1).max(120) }), 'params'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const p = await prisma.product.findFirst({ where: productWhere(String(req.params.productId)), select: { id: true } });
  if (!p) throw notFound('Product');
  await prisma.wishlistItem.upsert({ where: { customerId_productId: { customerId: c.id, productId: p.id } }, update: {}, create: { customerId: c.id, productId: p.id } });
  res.json(await wishlistView(c.id));
}));

wishlistRoutes.delete('/:productId', self, validate(z.object({ productId: z.string().min(1).max(120) }), 'params'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const p = await prisma.product.findFirst({ where: productWhere(String(req.params.productId)), select: { id: true } });
  if (p) await prisma.wishlistItem.deleteMany({ where: { customerId: c.id, productId: p.id } });
  res.json(await wishlistView(c.id));
}));

/** Adds the products saved while signed out. */
wishlistRoutes.post('/merge', self, validate(z.object({ productIds: z.array(z.string().min(1).max(120)).max(200) })), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const ids = req.body.productIds as string[];
  const products = ids.length ? await prisma.product.findMany({ where: { OR: ids.map(productWhere) }, select: { id: true } }) : [];
  await prisma.wishlistItem.createMany({ data: products.map((p) => ({ customerId: c.id, productId: p.id })), skipDuplicates: true });
  res.json(await wishlistView(c.id));
}));

// ═════════════════════════════ coupons and checkout
export const couponRoutes = secureRouter('/coupons');

couponRoutes.post('/validate', self, couponLimiter, validate(z.object({ code: z.string().trim().min(2).max(40), deliveryMethod: methodSchema.default('HOME_DELIVERY') })), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const qt = await quote(c, await cartItemsFor(c.id), { deliveryMethod: req.body.deliveryMethod, couponCode: req.body.code });
  const v = quoteView(qt, req.body.deliveryMethod);
  res.json({ valid: Boolean(v.coupon?.valid), message: v.coupon?.message ?? null, code: v.coupon?.code, discount: v.coupon?.discount ?? 0, totals: v });
}));

export const checkoutRoutes = secureRouter('/checkout');

const checkoutBase = z.object({
  deliveryMethod: methodSchema,
  addressId: z.string().uuid().nullish(),
  retailPointId: z.string().trim().max(60).nullish(),
  couponCode: z.string().trim().max(40).nullish(),
});

/** Server-side totals for the checkout page (never trust totals from the browser). */
checkoutRoutes.post('/quote', self, couponLimiter, validate(checkoutBase), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const qt = await quote(c, await cartItemsFor(c.id), req.body);
  res.json({ ...quoteView(qt, req.body.deliveryMethod), wallet: await walletForCheckout(c.id, qt.totals.totalCents) });
}));

/** Places the order and returns the PayFast form to post. The order is only paid once the ITN is verified. */
checkoutRoutes.post('', self, checkoutLimiter, validate(checkoutBase.extend({ walletAmount: z.number().min(0).max(1_000_000).optional(), acceptTerms: z.literal(true, { errorMap: () => ({ message: 'Please accept the Terms and Conditions.' }) }) })), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const u = req.user!;
  const result = await placeOrder({ id: u.id, email: u.email, firstName: u.firstName, lastName: u.lastName }, c, req.body);
  const order = await prisma.order.findUniqueOrThrow({ where: { id: result.order.id }, include: orderInclude });
  res.status(201).json({ order: orderDetailView(order), payment: { reference: result.payment.reference, amount: num(result.payment.amount), mode: result.payment.mode, payBy: result.expiresAt.toISOString() }, walletAmount: num(order.walletAmount), redirect: result.redirect });
}));

/** Pay again for an unpaid order (after a failed or abandoned payment). Holds the stock again. */
checkoutRoutes.post('/orders/:orderNumber/pay', self, checkoutLimiter, validate(z.object({ orderNumber: z.string().min(5).max(40) }), 'params'), asyncHandler(async (req, res) => {
  const c = await customerFor(req.user!.id);
  const order = await prisma.order.findFirst({ where: { orderNumber: String(req.params.orderNumber), customerId: c.id } });
  if (!order) throw notFound('Order');
  if (wasPaid(order.paymentState)) throw conflict('This order is already paid.');
  const payment = await prepareRetry(order.id, actorFrom(req, 'CUSTOMER'), newPaymentReference());
  const u = req.user!;
  const redirect = buildRedirect({ reference: payment.reference, orderNumber: order.orderNumber, amount: Number(payment.amount), firstName: u.firstName, lastName: u.lastName, email: u.email, itemName: `Martify order ${order.orderNumber}` });
  const fresh = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
  res.json({ order: orderDetailView(fresh), payment: { reference: payment.reference, amount: num(payment.amount), mode: payment.mode, payBy: fresh.reservationExpiresAt?.toISOString() ?? null }, redirect });
}));

// ═════════════════════════════ notifications (every signed-in user: customers, vendors and staff)
export const notificationRoutes = secureRouter('/notifications');

const notifQuery = z.object({ unread: z.enum(['true', 'false']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) });

notificationRoutes.get('', 'authenticated', validate(notifQuery, 'query'), asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof notifQuery>;
  const where = { userId: req.user!.id, ...(q.unread === 'true' ? { readAt: null } : {}) };
  const [total, unread, rows] = await Promise.all([
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { userId: req.user!.id, readAt: null } }),
    prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  res.json({ ...pageOf(rows.map((n) => ({ id: n.id, type: n.templateKey, title: n.title, body: n.body, link: n.link, read: Boolean(n.readAt), createdAt: n.createdAt.toISOString() })), total, q.page, q.pageSize), unread });
}));

notificationRoutes.post('/:id/read', 'authenticated', validate(z.object({ id: z.string().uuid() }), 'params'), asyncHandler(async (req, res) => {
  const { count } = await prisma.notification.updateMany({ where: { id: String(req.params.id), userId: req.user!.id }, data: { readAt: new Date() } });
  if (!count) throw notFound('Notification');
  res.json({ read: true });
}));

notificationRoutes.post('/read-all', 'authenticated', validate(z.object({}).passthrough()), asyncHandler(async (req, res) => {
  const { count } = await prisma.notification.updateMany({ where: { userId: req.user!.id, readAt: null }, data: { readAt: new Date() } });
  res.json({ updated: count });
}));
