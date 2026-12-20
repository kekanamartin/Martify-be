import { expect } from 'vitest';
import { P, api, bearer } from './helpers';
import { prisma } from '../src/lib/prisma';
import { buildItn } from '../src/modules/commerce/payments';
import { formBody } from '../src/modules/commerce/payfast';

/** Shared helpers for tests that place and pay real orders against the test database. */

export async function fillCart(token: string, items: { slug: string; quantity: number; variantId?: string }[]) {
  await api().delete(`${P}/cart`).set(bearer(token)).expect(200);
  for (const it of items) {
    const res = await api().post(`${P}/cart/items`).set(bearer(token)).send({ productId: it.slug, quantity: it.quantity, variantId: it.variantId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }
}

export async function homeAddressFor(email: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { customer: { include: { addresses: true } } } });
  return user.customer!.addresses.find((a) => a.label === 'Home')!.id;
}

export async function checkout(token: string, addressId: string, body: Record<string, unknown> = {}) {
  return api().post(`${P}/checkout`).set(bearer(token)).send({ deliveryMethod: 'HOME_DELIVERY', addressId, acceptTerms: true, ...body });
}

export async function payOrder(orderNumber: string) {
  const payment = await prisma.payment.findFirstOrThrow({ where: { order: { orderNumber } }, orderBy: { createdAt: 'desc' } });
  const res = await api().post(`${P}/payments/payfast/itn`).type('form').send(formBody(buildItn(payment, { status: 'COMPLETE', orderNumber })));
  expect(res.status).toBe(200);
  return payment;
}

/** Fills the cart, checks out and pays. Returns the order number. */
export async function placePaidOrder(token: string, addressId: string, items: { slug: string; quantity: number; variantId?: string }[], extra: Record<string, unknown> = {}) {
  await fillCart(token, items);
  const res = await checkout(token, addressId, extra);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const orderNumber = res.body.order.orderNumber as string;
  await payOrder(orderNumber);
  return orderNumber;
}
