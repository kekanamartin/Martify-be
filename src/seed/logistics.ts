import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { PrismaClient } from '@prisma/client';
import { ensureMartifyCode } from '../modules/logistics/codes';
import { hashCode } from '../modules/logistics/collection-code';
import { moveStock } from '../modules/logistics/ledger';
import { nextReference } from '../modules/logistics/references';
import type { Actor } from '../modules/commerce/common';
import { PROVINCES, SEED_PASSWORD } from './data';

/**
 * Module 3 demo data: nine warehouses with staff and bins, stock in several warehouses, one finished
 * and one waiting inbound delivery, transfers (one asking for approval, one on the road), and a
 * distribution centre in every province. Safe to run again.
 */
const SEED: Actor = { id: null, role: 'SYSTEM' };
const TAPE_SKU = 'COS-TAP-6RL'; // only 2 in the Gauteng warehouse, used by the overselling tests

export const LOGISTICS_USERS = [
  ...PROVINCES.filter((p) => p.code !== 'GP').map((p, i) => ({ email: `warehouse.${p.code.toLowerCase()}@martify.test`, firstName: 'Manager', lastName: p.name, mobile: `+2782000110${i + 1}`, role: 'WAREHOUSE_MANAGER', warehouse: `WH-${p.code}-01` })),
  { email: 'picker.gp@martify.test', firstName: 'Thandi', lastName: 'Picker', mobile: '+27820001201', role: 'WAREHOUSE_PICKER', warehouse: 'WH-GP-01' },
  { email: 'receiver.gp@martify.test', firstName: 'Sizwe', lastName: 'Receiver', mobile: '+27820001202', role: 'WAREHOUSE_RECEIVER', warehouse: 'WH-GP-01' },
  { email: 'picker.kzn@martify.test', firstName: 'Nomsa', lastName: 'Picker', mobile: '+27820001203', role: 'WAREHOUSE_PICKER', warehouse: 'WH-KZN-01' },
  { email: 'receiver.kzn@martify.test', firstName: 'Bheki', lastName: 'Receiver', mobile: '+27820001204', role: 'WAREHOUSE_RECEIVER', warehouse: 'WH-KZN-01' },
  { email: 'dc.kzn@martify.test', firstName: 'Pravin', lastName: 'Distribution', mobile: '+27820001301', role: 'DC_MANAGER', dc: 'DC-KZN-01' },
  { email: 'retailpoint.umhlanga@martify.test', firstName: 'Lindiwe', lastName: 'Operator', mobile: '+27820001401', role: 'RETAIL_POINT_OPERATOR', retailPoint: 'RP-KZN-0001' },
] as { email: string; firstName: string; lastName: string; mobile: string; role: string; warehouse?: string; dc?: string; retailPoint?: string }[];

export async function seedLogistics(prisma: PrismaClient) {
  const passwordHash = await bcrypt.hash(SEED_PASSWORD, 10);
  // Bins in every warehouse.
  const warehouses = await prisma.warehouse.findMany({ include: { province: true } });
  for (const w of warehouses) {
    for (const code of ['A-01-01', 'A-01-02', 'B-02-01']) await prisma.storageLocation.upsert({ where: { warehouseId_code: { warehouseId: w.id, code } }, update: {}, create: { warehouseId: w.id, code } });
  }
  // Staff.
  for (const u of LOGISTICS_USERS) {
    const role = await prisma.role.findUniqueOrThrow({ where: { key: u.role } });
    const user = await prisma.user.upsert({
      where: { email: u.email }, update: {},
      create: { email: u.email, mobile: u.mobile, firstName: u.firstName, lastName: u.lastName, passwordHash, emailVerifiedAt: new Date(), mobileVerifiedAt: new Date(), termsAcceptedAt: new Date(), lastLoginAt: new Date(), twoFactorEnabled: role.isStaff },
    });
    await prisma.userRole.upsert({ where: { userId_roleId: { userId: user.id, roleId: role.id } }, update: {}, create: { userId: user.id, roleId: role.id } });
    if (u.warehouse) {
      const w = await prisma.warehouse.findUniqueOrThrow({ where: { code: u.warehouse } });
      await prisma.warehouseStaff.upsert({ where: { warehouseId_userId: { warehouseId: w.id, userId: user.id } }, update: {}, create: { warehouseId: w.id, userId: user.id, position: u.role === 'WAREHOUSE_PICKER' ? 'Picker / packer' : u.role === 'WAREHOUSE_RECEIVER' ? 'Receiver' : 'Manager' } });
    }
    if (u.dc) {
      const d = await prisma.distributionCentre.findUniqueOrThrow({ where: { code: u.dc } });
      await prisma.dcStaff.upsert({ where: { dcId_userId: { dcId: d.id, userId: user.id } }, update: {}, create: { dcId: d.id, userId: user.id } });
    }
    if (u.retailPoint) {
      const rp = await prisma.retailPoint.findUniqueOrThrow({ where: { code: u.retailPoint } });
      await prisma.retailPointStaff.upsert({ where: { retailPointId_userId: { retailPointId: rp.id, userId: user.id } }, update: {}, create: { retailPointId: rp.id, userId: user.id } });
    }
  }

  // Stock in several more warehouses (not the overselling test product).
  const products = await prisma.product.findMany({ where: { fulfilment: 'WAREHOUSE', status: 'PUBLISHED', sku: { not: TAPE_SKU }, variants: { none: {} } }, orderBy: { sku: 'asc' } });
  const spread = [['WH-WC-01', 15], ['WH-EC-01', 8], ['WH-FS-01', 10]] as const;
  for (const p of products) {
    for (const [code, qty] of spread) {
      const w = warehouses.find((x) => x.code === code)!;
      const bin = await prisma.storageLocation.findUniqueOrThrow({ where: { warehouseId_code: { warehouseId: w.id, code: 'A-01-01' } } });
      const has = await prisma.inventory.findFirst({ where: { warehouseId: w.id, productId: p.id, variantId: null } });
      if (!has) await prisma.$transaction((tx) => moveStock(tx, { warehouseId: w.id, productId: p.id, locationId: bin.id, delta: qty, type: 'receipt', reference: 'SEED', reason: 'Opening stock', actor: SEED }));
    }
  }
  for (const p of await prisma.product.findMany({ where: { fulfilment: 'WAREHOUSE' }, select: { id: true } })) await prisma.$transaction((tx) => ensureMartifyCode(tx, p.id));

  // Inbound deliveries from Coastal Office Supply: one still on its way, one received with a short and a damaged unit.
  const coastal = await prisma.vendor.findUnique({ where: { slug: 'coastal-office-supply' } });
  const gp = warehouses.find((w) => w.code === 'WH-GP-01')!;
  const paper = await prisma.product.findFirst({ where: { sku: 'COS-PAP-A45' } });
  const tape = await prisma.product.findFirst({ where: { sku: TAPE_SKU } });
  if (coastal && paper && tape && !(await prisma.inboundShipment.findFirst({ where: { notes: 'Seed delivery (waiting)' } }))) {
    await prisma.$transaction(async (tx) => {
      await tx.inboundShipment.create({ data: { reference: await nextReference(tx, 'IBS'), vendorId: coastal.id, warehouseId: gp.id, carrier: 'Vendor van', expectedAt: new Date(Date.now() + 2 * 86_400_000), notes: 'Seed delivery (waiting)', items: { create: [{ productId: paper.id, expectedQty: 40 }, { productId: tape.id, expectedQty: 24 }] } } });
    });
  }
  const wc = warehouses.find((w) => w.code === 'WH-WC-01')!;
  const kettle = await prisma.product.findFirst({ where: { sku: 'UHT-KTL-PPO' } });
  if (coastal && paper && !(await prisma.inboundShipment.findFirst({ where: { notes: 'Seed delivery (received)' } }))) {
    await prisma.$transaction(async (tx) => {
      const ref = await nextReference(tx, 'IBS');
      const bin = await tx.storageLocation.findUniqueOrThrow({ where: { warehouseId_code: { warehouseId: wc.id, code: 'B-02-01' } } });
      await tx.inboundShipment.create({ data: { reference: ref, vendorId: coastal.id, warehouseId: wc.id, carrier: 'Courier', notes: 'Seed delivery (received)', status: 'RECEIVED_WITH_DIFFERENCES', startedAt: new Date(Date.now() - 86_400_000), completedAt: new Date(Date.now() - 80_000_000), items: { create: [{ productId: paper.id, expectedQty: 30, receivedQty: 27, damagedQty: 1 }] } } });
      await moveStock(tx, { warehouseId: wc.id, productId: paper.id, locationId: bin.id, delta: 27, type: 'receipt', reference: ref, reason: 'Vendor delivery', actor: SEED });
      await moveStock(tx, { warehouseId: wc.id, productId: paper.id, locationId: bin.id, delta: 1, type: 'damage', bucket: 'DAMAGED', reference: ref, reason: 'Damaged on arrival', actor: SEED });
    });
  }

  // Transfers: Western Cape asks Gauteng for stock (waiting for approval), and Western Cape is sending kettles to the Eastern Cape (in transit).
  const ec = warehouses.find((w) => w.code === 'WH-EC-01')!;
  const headphones = await prisma.product.findFirst({ where: { sku: 'UHT-ANC-001' } });
  if (headphones && !(await prisma.stockTransfer.findFirst({ where: { reason: 'Seed transfer (waiting for approval)' } }))) {
    await prisma.$transaction(async (tx) => {
      await tx.stockTransfer.create({ data: { reference: await nextReference(tx, 'TRF'), fromWarehouseId: gp.id, toWarehouseId: wc.id, reason: 'Seed transfer (waiting for approval)', items: { create: [{ productId: headphones.id, quantity: 10 }] } } });
    });
  }
  if (kettle && !(await prisma.stockTransfer.findFirst({ where: { reason: 'Seed transfer (in transit)' } }))) {
    await prisma.$transaction(async (tx) => {
      const ref = await nextReference(tx, 'TRF');
      const t = await tx.stockTransfer.create({ data: { reference: ref, fromWarehouseId: wc.id, toWarehouseId: ec.id, status: 'IN_TRANSIT', reason: 'Seed transfer (in transit)', approvedAt: new Date(), dispatchedAt: new Date(), items: { create: [{ productId: kettle.id, quantity: 5, dispatchedQty: 5 }] } } });
      const bin = await tx.inventory.findFirst({ where: { warehouseId: wc.id, productId: kettle.id } });
      if (bin) await moveStock(tx, { warehouseId: wc.id, productId: kettle.id, inventoryId: bin.id, delta: -5, type: 'transfer_out', reference: t.reference, reason: `Transfer to ${ec.code}`, actor: SEED });
    });
  }
}

/** Sample parcels for a developer's screen: one waiting at a Retail Point (code 123456) and one packed for home delivery. Never used in the test database. */
export async function seedLogisticsSample(prisma: PrismaClient) {
  if (await prisma.order.findUnique({ where: { orderNumber: 'MTF-26-DEMO01' } })) {
    // An older seed placed the demo orders after they were paid: put the placed time a few minutes before the paid time.
    for (const n of ['MTF-26-DEMO01', 'MTF-26-DEMO02']) {
      const o = await prisma.order.findUnique({ where: { orderNumber: n } });
      if (o?.paidAt && o.createdAt > o.paidAt) {
        const placed = new Date(o.paidAt.getTime() - 4 * 60_000);
        await prisma.order.update({ where: { id: o.id }, data: { createdAt: placed } });
        await prisma.vendorOrder.updateMany({ where: { orderId: o.id }, data: { createdAt: placed } });
      }
    }
    // The demo home parcel already has its courier task, so it is "ready for the courier", not "packed".
    await prisma.vendorOrder.updateMany({ where: { subOrderNumber: 'MTF-26-DEMO02-1', status: 'PACKED', shipments: { some: {} } }, data: { status: 'READY_FOR_COURIER_COLLECTION' } });
    await prisma.order.updateMany({ where: { orderNumber: 'MTF-26-DEMO02', status: 'PACKED' }, data: { status: 'READY_FOR_COURIER_COLLECTION' } });
    return;
  }
  const customer = await prisma.customer.findFirstOrThrow({ where: { user: { email: 'customer@martify.test' } }, include: { user: true, addresses: { where: { isDefault: true } } } });
  const product = await prisma.product.findFirstOrThrow({ where: { sku: 'UHT-ANC-001' } });
  const gp = await prisma.warehouse.findUniqueOrThrow({ where: { code: 'WH-GP-01' } });
  const rp = await prisma.retailPoint.findUniqueOrThrow({ where: { code: 'RP-GP-0001' } });
  const driver = await prisma.deliveryPartner.findFirst({ orderBy: { createdAt: 'asc' } });
  const addr = customer.addresses[0];
  const bin = await prisma.inventory.findFirst({ where: { warehouseId: gp.id, productId: product.id } });
  const mk = async (n: number, method: 'RETAIL_POINT' | 'HOME_DELIVERY') => {
    const orderNumber = `MTF-26-DEMO0${n}`;
    const fee = method === 'RETAIL_POINT' ? 59 : 99;
    const total = 2399 + fee;
    const vat = Math.round(((2399 * 15) / 115) * 100) / 100;
    const status = method === 'RETAIL_POINT' ? 'READY_FOR_COLLECTION' : 'READY_FOR_COURIER_COLLECTION';
    // Placed first, then paid a few minutes later (the paid time is never before the placed time).
    const placedAt = new Date(Date.now() - 3 * 86_400_000 - 10 * 60_000);
    const paidAt = new Date(placedAt.getTime() + 4 * 60_000);
    const tracking = `MTRDEMO000${n}`;
    const order = await prisma.order.create({
      data: {
        orderNumber, createdAt: placedAt, customerId: customer.id, email: customer.user.email, phone: customer.user.mobile, status, paymentState: 'PAID', deliveryMethod: method,
        shippingAddress: method === 'HOME_DELIVERY' && addr ? { recipient: addr.recipient, phone: addr.phone, line1: addr.line1, suburb: addr.suburb, city: addr.city, province: addr.province, postalCode: addr.postalCode } : undefined,
        retailPointId: method === 'RETAIL_POINT' ? rp.id : null, subtotal: 2399, deliveryFee: fee, vatTotal: vat, total, totalWeightKg: 0.6, termsAcceptedAt: new Date(), paidAt,
        payments: { create: { mode: 'mock', reference: `PAY-DEMO000${n}`, amount: total, status: 'COMPLETE', verifiedAt: paidAt, providerPaymentId: `DEMO${n}` } },
      },
    });
    const sub = await prisma.vendorOrder.create({
      data: {
        orderId: order.id, createdAt: placedAt, vendorId: product.vendorId, subOrderNumber: `${orderNumber}-1`, fulfilment: 'WAREHOUSE', warehouseId: gp.id, trackingNumber: tracking, status, subtotal: 2399, deliveryFee: fee, vatAmount: vat,
        commissionAmount: 143.94, vendorAmount: 2255.06, total, weightKg: 0.6, packedWeightKg: 0.7, packedAt: new Date(Date.now() - 2 * 86_400_000), dispatchedAt: new Date(Date.now() - 2 * 86_400_000), vatRegistered: true,
      },
    });
    await prisma.orderItem.create({
      data: { orderId: order.id, vendorOrderId: sub.id, productId: product.id, categoryId: product.categoryId, name: product.name, sku: product.sku, quantity: 1, listUnitPrice: 3299, unitPrice: 2399, lineSubtotal: 2399, vatRate: 15, vatAmount: vat, lineTotal: 2399, commissionRate: 6, commissionAmount: 143.94, vendorAmount: 2255.06, weightKg: 0.6 },
    });
    if (bin) await prisma.$transaction((tx) => moveStock(tx, { warehouseId: gp.id, productId: product.id, inventoryId: bin.id, delta: -1, type: 'pick', reference: sub.subOrderNumber, reason: 'Picked for order', actor: SEED }));
    return { order, sub };
  };
  const ev = (vendorOrderId: string, type: string, message: string, location: string | null, ago: number) => ({ vendorOrderId, type, message, location, source: 'SCAN', createdAt: new Date(Date.now() - ago * 3_600_000) });

  const a = await mk(1, 'RETAIL_POINT');
  const hold = new Date(Date.now() + 6 * 86_400_000);
  const rpParcelId = crypto.randomUUID();
  await prisma.retailPointParcel.create({ data: { id: rpParcelId, vendorOrderId: a.sub.id, retailPointId: rp.id, status: 'READY', receivedAt: new Date(Date.now() - 86_400_000), readyAt: new Date(Date.now() - 86_400_000), holdUntil: hold, otpHash: hashCode(rpParcelId, '123456'), otpExpiresAt: hold } });
  await prisma.shipmentEvent.createMany({ data: [
    ev(a.sub.id, 'PACKED', 'Your parcel has been packed.', gp.name, 60), ev(a.sub.id, 'DISPATCHED_TO_DC', 'Dispatched to Gauteng Distribution Centre.', gp.name, 54), ev(a.sub.id, 'DC_SCAN_IN', 'Arrived at Gauteng Distribution Centre.', 'Gauteng Distribution Centre', 40),
    ev(a.sub.id, 'DISPATCHED_TO_RETAIL_POINT', `Dispatched to ${rp.name}.`, 'Gauteng Distribution Centre', 30), ev(a.sub.id, 'READY_FOR_COLLECTION', `Ready for collection at ${rp.name}.`, rp.name, 24),
  ] });
  const b = await mk(2, 'HOME_DELIVERY');
  const sh = await prisma.shipment.create({ data: { vendorOrderId: b.sub.id, kind: 'HOME_DELIVERY', status: driver ? 'ASSIGNED' : 'CREATED', provider: 'MOCK', providerOrderId: 'MOCK-DEMO0002', fromLabel: gp.name, toLabel: 'Customer address', fromWarehouseId: gp.id, driverId: driver?.id ?? null } });
  await prisma.shipmentEvent.createMany({ data: [ev(b.sub.id, 'PACKED', 'Your parcel has been packed.', gp.name, 5), { ...ev(b.sub.id, 'DISPATCHED', 'Ready for the courier.', gp.name, 4), shipmentId: sh.id }] });
  await prisma.vendorOrder.update({ where: { id: b.sub.id }, data: { courierReference: 'MOCK-DEMO0002' } });
}
