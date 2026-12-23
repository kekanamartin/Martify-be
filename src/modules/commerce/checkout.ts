import type { Customer, Prisma, Product, ProductImage, ProductVariant, Vendor } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { conflict, notFound, unprocessable } from '../../lib/errors';
import { getSettings } from '../../services/settings';
import { notify } from '../../services/notifications';
import { computeTotals, fromCents, toCents, type CouponInput, type Method, type PriceLineInput, type PricingRules, type Totals, type WeightBand } from './pricing';
import { checkCoupon, claimCouponUse, couponInput, promoPrices, type PromoPrice } from './promotions-service';
import { reserveLine } from './stock';
import { chooseWarehouse } from '../logistics/warehouse-choice';
import { buildRedirect } from './payfast';
import { confirmPayment } from './orders';
import { reserveWalletForOrder } from '../finance/postings';
import { walletShare } from '../finance/wallets';
import { ruleResolver } from '../finance/commissions';
import { newOrderNumber, newPaymentReference, newTrackingNumber, productWhere, rand, isUuid, type Tx } from './common';
import { env } from '../../config/env';
import { normalisePublicUrl } from '../../services/storage';

export interface CheckoutRules extends PricingRules {
  holdMinutes: number;
  maxQtyPerLine: number;
  coolingOffDays: number;
  freeThreshold: number;
}

/** Every money rule for checkout, read from the settings table. */
export async function loadPricingRules(): Promise<CheckoutRules> {
  const s = await getSettings([
    'tax.vat_rate', 'delivery.free_threshold', 'delivery.weight_bands', 'delivery.fee_mode', 'tax.martify_vat_registered',
    'retail_point.max_parcel_kg', 'checkout.reservation_minutes', 'checkout.max_quantity_per_line', 'checkout.cooling_off_days',
  ]);
  return {
    vatRatePct: Number(s['tax.vat_rate'] ?? 0),
    freeThresholdCents: toCents(s['delivery.free_threshold'] ?? 0),
    freeThreshold: Number(s['delivery.free_threshold'] ?? 0),
    weightBands: (s['delivery.weight_bands'] ?? []) as WeightBand[],
    feeMode: s['delivery.fee_mode'] === 'per_vendor' ? 'per_vendor' : 'per_order',
    martifyVatRegistered: s['tax.martify_vat_registered'] === true,
    retailPointMaxKg: Number(s['retail_point.max_parcel_kg'] ?? 20),
    holdMinutes: Number(s['checkout.reservation_minutes'] ?? 30),
    maxQtyPerLine: Number(s['checkout.max_quantity_per_line'] ?? 20),
    coolingOffDays: Number(s['checkout.cooling_off_days'] ?? 7),
  };
}

export interface CartRequestItem {
  productId: string;
  variantId?: string | null;
  quantity: number;
}

type LoadedProduct = Product & { vendor: Vendor; images: ProductImage[]; variants: ProductVariant[]; inventory: { quantityOnHand: number; quantityReserved: number }[] };

export interface BuiltLine {
  key: string;
  /** The commission rule that gave the rate (empty for the default rate). */
  ruleId: string | null;
  product: LoadedProduct;
  variant: ProductVariant | null;
  quantity: number;
  promo: PromoPrice | null;
  available: number;
  problem: string | null;
  input: PriceLineInput;
}

/** Units that can be bought now: vendor-held stock, or free warehouse stock for warehouse-fulfilled products. */
export const availableStock = (p: LoadedProduct) =>
  p.fulfilment === 'WAREHOUSE' ? p.inventory.reduce((s, i) => s + Math.max(0, i.quantityOnHand - i.quantityReserved), 0) : p.stockQuantity;

/**
 * Loads and prices the requested items with today's prices, promotions and stock. Never trusts
 * a price from the browser. Items that cannot be bought get a `problem` and are left out of totals.
 */
export async function buildLines(items: CartRequestItem[], rules: CheckoutRules, now = new Date()): Promise<BuiltLine[]> {
  const merged = new Map<string, CartRequestItem>();
  for (const it of items) {
    const k = `${it.productId}|${it.variantId ?? ''}`;
    const prev = merged.get(k);
    merged.set(k, { ...it, quantity: (prev?.quantity ?? 0) + it.quantity });
  }
  const list = [...merged.values()];
  const products = await prisma.product.findMany({
    where: { OR: list.map((i) => productWhere(i.productId)) },
    include: { vendor: true, images: { orderBy: { sortOrder: 'asc' }, take: 1 }, variants: true, inventory: { select: { quantityOnHand: true, quantityReserved: true }, where: { warehouse: { active: true } } } },
  });
  const find = (id: string) => products.find((p) => p.id === id || p.slug === id);
  const promos = await promoPrices(products.map((p) => p.id), now);
  const resolve = await ruleResolver(now);
  const out: BuiltLine[] = [];
  for (const it of list) {
    const product = find(it.productId);
    if (!product) continue; // deleted product: silently dropped from the cart
    const variant = it.variantId ? (product.variants.find((v) => v.id === it.variantId && v.active) ?? null) : null;
    const available = availableStock(product);
    let problem: string | null = null;
    if (product.status !== 'PUBLISHED' || product.vendor.status !== 'APPROVED') problem = 'This product is no longer available.';
    else if (it.variantId && !variant) problem = 'This option is no longer available. Choose another option.';
    else if (!it.variantId && product.variants.some((v) => v.active)) problem = `Choose an option for “${product.name}” before you check out.`;
    else if (it.quantity > rules.maxQtyPerLine) problem = `You can buy up to ${rules.maxQtyPerLine} of one product per order.`;
    else if (available <= 0) problem = 'Sold out.';
    else if (it.quantity > available) problem = `Only ${available} left.`;
    const rule = resolve(product.vendorId, product.categoryId);
    const promo = promos.get(product.id) ?? null;
    const listPrice = variant?.price != null ? Number(variant.price) : Number(product.effectivePrice);
    const usePromo = promo && promo.price < listPrice && (promo.remaining == null || promo.remaining >= it.quantity) ? promo : null;
    const unitPrice = usePromo ? usePromo.price : listPrice;
    out.push({
      key: `${product.slug}${variant ? `:${variant.id}` : ''}`,
      ruleId: rule.ruleId,
      product,
      variant,
      quantity: it.quantity,
      promo: usePromo,
      available,
      problem,
      input: {
        key: `${product.id}|${variant?.id ?? ''}`,
        vendorId: product.vendorId,
        groupKey: `${product.vendorId}:${product.fulfilment}`,
        vatRegistered: product.vendor.vatRegistered && product.vatApplicable,
        commissionRatePct: rule.ratePct,
        unitListCents: toCents(listPrice),
        unitPriceCents: toCents(unitPrice),
        quantity: it.quantity,
        unitWeightKg: Number(product.weightKg),
        promoFundedBy: usePromo ? usePromo.fundedBy : null,
      },
    });
  }
  return out;
}

export interface QuoteInput {
  deliveryMethod: Method;
  couponCode?: string | null;
  addressId?: string | null;
  retailPointId?: string | null;
}

export interface Quote {
  lines: BuiltLine[];
  totals: Totals;
  coupon: { code: string; valid: boolean; message: string | null; couponId: string | null; input: CouponInput | null; fundedBy: string | null } | null;
  rules: CheckoutRules;
}

/** Prices the customer's cart for a delivery method and optional coupon (all on the server). */
export async function quote(customer: Customer, items: CartRequestItem[], q: QuoteInput, db: Tx | typeof prisma = prisma): Promise<Quote> {
  const rules = await loadPricingRules();
  const lines = await buildLines(items, rules);
  const good = lines.filter((l) => !l.problem);
  let coupon: Quote['coupon'] = null;
  let couponForTotals: CouponInput | null = null;
  if (q.couponCode) {
    const eligible = (c: CouponInput) => good.filter((l) => !c.vendorId || l.input.vendorId === c.vendorId).reduce((s, l) => s + l.input.unitPriceCents * l.quantity, 0);
    const check = await checkCoupon(q.couponCode, customer.id, eligible, new Date(), db);
    const input = check.coupon ? couponInput(check.coupon) : null;
    coupon = { code: q.couponCode.trim().toUpperCase(), valid: !check.problem, message: check.problem, couponId: check.coupon?.id ?? null, input, fundedBy: check.coupon?.fundedBy ?? null };
    if (!check.problem) couponForTotals = input;
  }
  const totals = computeTotals(good.map((l) => l.input), q.deliveryMethod, rules, couponForTotals);
  return { lines, totals, coupon, rules };
}

/** Quote in the API response shape (rands). */
export function quoteView(qt: Quote, method: Method) {
  const { totals, lines, rules } = qt;
  const priced = new Map(totals.lines.map((l) => [l.key, l]));
  const goods = totals.subtotalCents - totals.discountCents;
  const vendorNames = new Map(lines.map((l) => [l.product.vendorId, l.product.vendor]));
  const problems = lines.filter((l) => l.problem).map((l) => ({ productId: l.product.slug, variantId: l.variant?.id ?? null, message: l.problem, needsOption: !l.variant && l.product.variants.some((v) => v.active) }));
  return {
    deliveryMethod: method,
    items: lines.map((l) => {
      const p = priced.get(l.input.key);
      return {
        key: l.key,
        productId: l.product.slug,
        productUuid: l.product.id,
        variantId: l.variant?.id ?? null,
        variantOptions: l.variant?.options ?? null,
        name: l.product.name,
        sku: l.variant?.sku ?? l.product.sku,
        image: normalisePublicUrl(l.product.images[0]?.url ?? null),
        vendorId: l.product.vendor.slug,
        vendorName: l.product.vendor.businessName,
        fulfilment: l.product.fulfilment === 'WAREHOUSE' ? 'warehouse' : 'vendor',
        quantity: l.quantity,
        available: l.available,
        listUnitPrice: fromCents(l.input.unitListCents),
        unitPrice: fromCents(l.input.unitPriceCents),
        promotion: l.promo ? { type: l.promo.type, title: l.promo.title, endsAt: l.promo.endsAt.toISOString() } : null,
        lineSubtotal: p ? fromCents(p.lineSubtotalCents) : 0,
        couponDiscount: p ? fromCents(p.couponDiscountCents) : 0,
        lineTotal: p ? fromCents(p.lineTotalCents) : 0,
        vatIncluded: p ? fromCents(p.vatCents) : 0,
        weightKg: p?.weightKg ?? Number(l.product.weightKg) * l.quantity,
        problem: l.problem,
        needsOption: !l.variant && l.product.variants.some((v) => v.active),
        optionChoices: l.product.variants.filter((v) => v.active).map((v) => ({
          id: v.id, options: v.options, label: Object.values((v.options ?? {}) as Record<string, string>).join(' / '),
          price: v.price == null ? fromCents(l.input.unitListCents) : Number(v.price), inStock: v.stockQuantity > 0 || l.product.fulfilment === 'WAREHOUSE',
        })),
        /** What the line costs at today's price, shown even while the line cannot be bought yet (needs an option, no stock). */
        estimate: Math.round(fromCents(l.input.unitPriceCents) * l.quantity * 100) / 100,
      };
    }),
    parcels: totals.vendors.map((v) => {
      const vendor = vendorNames.get(v.vendorId)!;
      return {
        vendorId: vendor.slug,
        vendorName: vendor.businessName,
        fulfilment: v.groupKey.endsWith(':WAREHOUSE') ? 'warehouse' : 'vendor',
        vatRegistered: vendor.vatRegistered,
        subtotal: fromCents(v.subtotalCents),
        discount: fromCents(v.discountCents),
        deliveryFee: fromCents(v.deliveryFeeCents),
        vatIncluded: fromCents(v.vatCents),
        total: fromCents(v.totalCents),
        weightKg: v.weightKg,
      };
    }),
    subtotal: fromCents(totals.subtotalCents),
    promoSavings: fromCents(totals.promoSavingsCents),
    discount: fromCents(totals.discountCents),
    deliveryFee: fromCents(totals.deliveryFeeCents),
    vatIncluded: fromCents(totals.vatCents),
    total: fromCents(totals.totalCents),
    totalWeightKg: totals.totalWeightKg,
    freeDelivery: totals.freeDelivery,
    freeDeliveryThreshold: rules.freeThreshold,
    amountToFreeDelivery: rules.freeThresholdCents > 0 ? fromCents(Math.max(0, rules.freeThresholdCents - goods)) : null,
    deliveryOptions: {
      homeDelivery: { available: totals.homeDeliveryFeeCents != null, fee: totals.homeDeliveryFeeCents == null ? null : fromCents(totals.homeDeliveryFeeCents) },
      retailPoint: { available: totals.retailPointFeeCents != null, fee: totals.retailPointFeeCents == null ? null : fromCents(totals.retailPointFeeCents), maxParcelKg: rules.retailPointMaxKg },
    },
    coupon: qt.coupon ? { code: qt.coupon.code, valid: qt.coupon.valid, message: qt.coupon.message, discount: qt.coupon.valid ? fromCents(totals.discountCents) : 0, fundedBy: qt.coupon.fundedBy } : null,
    holdMinutes: rules.holdMinutes,
    coolingOffDays: rules.coolingOffDays,
    problems: [...problems, ...(totals.methodProblem && lines.length ? [{ productId: null, message: totals.methodProblem }] : [])],
    canCheckout: lines.length > 0 && problems.length === 0 && !totals.methodProblem && (!qt.coupon || qt.coupon.valid),
  };
}

export interface PlaceOrderInput extends QuoteInput {
  acceptTerms: true;
  /** Wallet credit to use, in rand. Leave out to pay everything through PayFast. */
  walletAmount?: number;
}

/** The customer's cart items (server copy). */
export async function cartItemsFor(customerId: string): Promise<CartRequestItem[]> {
  const cart = await prisma.cart.findUnique({ where: { customerId }, include: { items: true } });
  return (cart?.items ?? []).map((i) => ({ productId: i.productId, variantId: i.variantId, quantity: i.quantity }));
}

/**
 * Checkout: re-prices the cart, then in one transaction creates the master order, one sub-order per
 * vendor (and fulfilment method), the lines, the stock reservations, the coupon use and the
 * PayFast payment record. Any stock or coupon conflict rolls everything back.
 */
export async function placeOrder(user: { id: string; email: string; firstName: string; lastName: string }, customer: Customer, input: PlaceOrderInput) {
  const items = await cartItemsFor(customer.id);
  if (!items.length) throw unprocessable('Your cart is empty.');

  let address: Prisma.InputJsonValue | null = null;
  let province: string | null = null;
  let retailPointId: string | null = null;
  let phone: string | null = null;
  if (input.deliveryMethod === 'HOME_DELIVERY') {
    if (!input.addressId) throw unprocessable('Choose a delivery address.', { fields: { addressId: 'Choose a delivery address.' } });
    const a = await prisma.customerAddress.findFirst({ where: { id: input.addressId, customerId: customer.id } });
    if (!a) throw notFound('Address');
    address = { label: a.label, recipient: a.recipient, phone: a.phone, line1: a.line1, line2: a.line2, suburb: a.suburb, city: a.city, province: a.province, postalCode: a.postalCode };
    province = a.province;
    phone = a.phone;
  } else {
    if (!input.retailPointId) throw unprocessable('Choose a Retail Point.', { fields: { retailPointId: 'Choose a Retail Point.' } });
    const rp = await prisma.retailPoint.findFirst({ where: { ...(isUuid(input.retailPointId) ? { id: input.retailPointId } : { code: input.retailPointId.toUpperCase() }), active: true }, include: { province: true } });
    if (!rp) throw notFound('Retail Point');
    retailPointId = rp.id;
    province = rp.province.name;
  }

  const qt = await quote(customer, items, input);
  const view = quoteView(qt, input.deliveryMethod);
  if (!view.canCheckout) {
    throw conflict(view.problems[0]?.message ?? qt.coupon?.message ?? 'Your cart has changed. Please check it and try again.');
  }
  const { totals, lines, rules } = qt;
  const expiresAt = new Date(Date.now() + rules.holdMinutes * 60_000);
  const walletCents = await walletShare(customer.id, totals.totalCents, input.walletAmount);
  const lineByKey = new Map(lines.map((l) => [l.input.key, l]));

  const order = await prisma.$transaction(
    async (tx) => {
      if (qt.coupon?.couponId) {
        // Re-check per-customer use inside the transaction, then take a use atomically.
        const again = await checkCoupon(qt.coupon.code, customer.id, () => totals.subtotalCents, new Date(), tx);
        if (again.problem && !/Spend at least/.test(again.problem)) throw conflict(again.problem);
        if (!(await claimCouponUse(tx, qt.coupon.couponId))) throw conflict('This coupon has been fully used.');
      }
      let orderNumber = newOrderNumber();
      while (await tx.order.findUnique({ where: { orderNumber } })) orderNumber = newOrderNumber();
      const created = await tx.order.create({
        data: {
          orderNumber,
          customerId: customer.id,
          email: user.email,
          phone,
          deliveryMethod: input.deliveryMethod,
          shippingAddress: address ?? undefined,
          retailPointId,
          subtotal: fromCents(totals.subtotalCents),
          discountTotal: fromCents(totals.discountCents),
          deliveryFee: fromCents(totals.deliveryFeeCents),
          vatTotal: fromCents(totals.vatCents),
          total: fromCents(totals.totalCents),
          totalWeightKg: totals.totalWeightKg,
          couponId: qt.coupon?.couponId ?? null,
          couponCode: qt.coupon?.couponId ? qt.coupon.code : null,
          reservationExpiresAt: expiresAt,
          termsAcceptedAt: new Date(),
          pricingSnapshot: {
            vatRatePct: rules.vatRatePct, freeThreshold: rules.freeThreshold, feeMode: rules.feeMode, weightBands: rules.weightBands as unknown as Prisma.InputJsonValue,
            martifyVatRegistered: rules.martifyVatRegistered, retailPointMaxKg: rules.retailPointMaxKg, holdMinutes: rules.holdMinutes,
          },
        },
      });
      await tx.orderStatusHistory.create({ data: { orderId: created.id, toStatus: 'PENDING_PAYMENT', actorId: user.id, actorRole: 'CUSTOMER', reason: 'Order placed at checkout' } });

      for (const [i, v] of totals.vendors.entries()) {
        const fulfilment = v.groupKey.endsWith(':WAREHOUSE') ? ('WAREHOUSE' as const) : ('VENDOR' as const);
        const vLines = totals.lines.filter((l) => (l.groupKey ?? l.vendorId) === v.groupKey);
        const sub = await tx.vendorOrder.create({
          data: {
            orderId: created.id,
            vendorId: v.vendorId,
            subOrderNumber: `${orderNumber}-${i + 1}`,
            fulfilment,
            trackingNumber: newTrackingNumber(),
            subtotal: fromCents(v.subtotalCents),
            discount: fromCents(v.discountCents),
            discountMartify: fromCents(v.discountMartifyCents),
            discountVendor: fromCents(v.discountVendorCents),
            deliveryFee: fromCents(v.deliveryFeeCents),
            vatAmount: fromCents(v.vatCents),
            commissionAmount: fromCents(v.commissionCents),
            vendorAmount: fromCents(v.vendorAmountCents),
            total: fromCents(v.totalCents),
            weightKg: v.weightKg,
            vatRegistered: lineByKey.get(vLines[0].key)!.product.vendor.vatRegistered,
          },
        });
        await tx.orderStatusHistory.create({ data: { orderId: created.id, vendorOrderId: sub.id, toStatus: 'PENDING_PAYMENT', actorId: user.id, actorRole: 'CUSTOMER', reason: 'Order placed at checkout' } });
        let warehouseId: string | null = null;
        // One warehouse packs the whole parcel: the customer's province first, then the nearest with every item (Settings).
        if (fulfilment === 'WAREHOUSE') {
          const choice = await chooseWarehouse(tx, { province, lines: vLines.map((pl) => ({ productId: lineByKey.get(pl.key)!.product.id, name: lineByKey.get(pl.key)!.product.name, quantity: pl.quantity })) });
          warehouseId = choice.warehouseId;
          await tx.shipmentEvent.create({ data: { vendorOrderId: sub.id, type: 'WAREHOUSE_ASSIGNED', message: 'Your parcel will be packed at a Martify warehouse.', location: choice.province, source: 'SYSTEM', internal: { warehouse: choice.code, reason: choice.reason, customerProvince: province ?? null } } });
        }
        for (const pl of vLines) {
          const bl = lineByKey.get(pl.key)!;
          const item = await tx.orderItem.create({
            data: {
              orderId: created.id,
              vendorOrderId: sub.id,
              productId: bl.product.id,
              variantId: bl.variant?.id ?? null,
              variantOptions: (bl.variant?.options ?? undefined) as Prisma.InputJsonValue | undefined,
              promotionItemId: bl.promo?.promotionItemId ?? null,
              categoryId: bl.product.categoryId,
              name: bl.product.name,
              sku: bl.variant?.sku ?? bl.product.sku,
              imageUrl: normalisePublicUrl(bl.product.images[0]?.url ?? null),
              quantity: pl.quantity,
              listUnitPrice: fromCents(pl.unitListCents),
              unitPrice: fromCents(pl.unitPriceCents),
              lineSubtotal: fromCents(pl.lineSubtotalCents),
              promoDiscount: fromCents(pl.promoDiscountCents),
              promoFundedBy: pl.promoFundedBy,
              couponDiscount: fromCents(pl.couponDiscountCents),
              discountMartify: fromCents(pl.discountMartifyCents),
              discountVendor: fromCents(pl.discountVendorCents),
              vatRate: pl.vatRegistered ? rules.vatRatePct : 0,
              vatAmount: fromCents(pl.vatCents),
              lineTotal: fromCents(pl.lineTotalCents),
              commissionRate: pl.commissionRatePct,
              commissionRuleId: bl.ruleId,
              commissionAmount: fromCents(pl.commissionCents),
              vendorAmount: fromCents(pl.vendorAmountCents),
              weightKg: pl.weightKg,
            },
          });
          const r = await reserveLine(tx, {
            orderId: created.id, vendorOrderId: sub.id, orderItemId: item.id, productId: bl.product.id, productName: bl.product.name,
            fulfilment, quantity: pl.quantity, province, warehouseId, expiresAt,
          });
          warehouseId ??= r.warehouseId;
        }
        if (warehouseId) await tx.vendorOrder.update({ where: { id: sub.id }, data: { warehouseId } });
      }

      if (qt.coupon?.couponId) {
        await tx.couponRedemption.create({ data: { couponId: qt.coupon.couponId, customerId: customer.id, orderId: created.id, amount: fromCents(totals.discountCents) } });
      }
      if (walletCents > 0) await reserveWalletForOrder(tx, { id: created.id, orderNumber: created.orderNumber, customerId: customer.id }, walletCents, { id: user.id, role: 'CUSTOMER' });
      const payment = await tx.payment.create({
        data: { orderId: created.id, provider: walletCents >= totals.totalCents ? 'wallet' : 'payfast', mode: walletCents >= totals.totalCents ? 'wallet' : env.PAYFAST_MODE, reference: newPaymentReference(), amount: fromCents(totals.totalCents - walletCents) },
      });
      return { ...created, walletAmount: fromCents(walletCents), payment };
    },
    { timeout: 30_000, maxWait: 10_000 },
  );

  await notify('order.placed', { userId: user.id, email: user.email }, { firstName: user.firstName, orderNumber: order.orderNumber, total: rand(order.total), holdMinutes: rules.holdMinutes }, `/account/orders/${order.orderNumber}`);
  // Wallet credit covers the whole order: there is nothing to send to PayFast, so the order is paid now.
  if (order.payment.provider === 'wallet') {
    await confirmPayment(order.payment.id, { providerPaymentId: null, method: 'wallet' });
    return { order, payment: order.payment, redirect: null, expiresAt };
  }
  const redirect = buildRedirect({
    reference: order.payment.reference,
    orderNumber: order.orderNumber,
    amount: Number(order.payment.amount),
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    itemName: `Martify order ${order.orderNumber}`,
  });
  return { order, payment: order.payment, redirect, expiresAt };
}
