import type { Invoice, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getSetting } from '../../services/settings';
import { PdfDoc } from './pdf';
import type { Tx } from './common';

/**
 * Tax invoices in the vendor's name (Martify acts as agent). One per paid sub-order.
 * Numbers come from a counter row that is locked and incremented inside the issuing
 * transaction: sequential with no gaps (a rolled-back transaction rolls the counter back too)
 * and never reused (invoices are never deleted).
 */
export async function nextInvoiceSequence(tx: Tx): Promise<number> {
  const rows = await tx.$queryRaw<{ seq: number }[]>`UPDATE "document_counters" SET "next_value" = "next_value" + 1, "updated_at" = NOW() WHERE "key" = 'invoice' RETURNING "next_value" - 1 AS "seq"`;
  if (rows.length) return Number(rows[0].seq);
  await tx.$executeRaw`INSERT INTO "document_counters" ("key", "next_value", "updated_at") VALUES ('invoice', 1, NOW()) ON CONFLICT DO NOTHING`;
  return nextInvoiceSequence(tx);
}

export const invoiceNumber = (seq: number) => `INV-${String(seq).padStart(6, '0')}`;

const money = (v: unknown) => Number(Number(v ?? 0).toFixed(2));

/** Issues the invoice for a sub-order (once; returns the existing one if already issued). */
export async function issueInvoice(tx: Tx, vendorOrderId: string): Promise<Invoice> {
  const existing = await tx.invoice.findUnique({ where: { vendorOrderId } });
  if (existing) return existing;
  const sub = await tx.vendorOrder.findUniqueOrThrow({
    where: { id: vendorOrderId },
    include: { vendor: true, items: true, order: { include: { customer: { include: { user: true } }, retailPoint: true } } },
  });
  const note = await getSetting<string>('tax.invoice_seller_note').catch(() => '');
  const seq = await nextInvoiceSequence(tx);
  const o = sub.order;
  const u = o.customer.user;
  const v = sub.vendor;
  const vat = sub.vatRegistered;
  const snapshot = {
    title: vat ? 'Tax invoice' : 'Invoice',
    invoiceNumber: invoiceNumber(seq),
    issuedAt: new Date().toISOString(),
    orderNumber: o.orderNumber,
    subOrderNumber: sub.subOrderNumber,
    seller: {
      tradingName: v.businessName,
      registeredName: v.registeredName,
      registrationNumber: v.registrationNumber,
      vatRegistered: vat,
      vatNumber: vat ? v.vatNumber : null,
      address: [v.addressLine1, v.addressLine2, v.suburb, v.city, v.province, v.postalCode].filter(Boolean).join(', '),
    },
    agentNote: note,
    buyer: {
      name: `${u.firstName} ${u.lastName}`.trim(),
      email: o.email,
      address: o.shippingAddress ?? (o.retailPoint ? { collection: `${o.retailPoint.name}, ${o.retailPoint.address}` } : null),
    },
    lines: sub.items.map((i) => ({
      description: i.name,
      sku: i.sku,
      quantity: i.quantity,
      unitPrice: money(i.unitPrice),
      discount: money(i.couponDiscount),
      vatRate: vat ? Number(i.vatRate) : 0,
      vatAmount: vat ? money(i.vatAmount) : 0,
      total: money(i.lineTotal),
    })),
    goodsTotal: money(Number(sub.total) - Number(sub.deliveryFee)),
    vatTotal: vat ? money(sub.items.reduce((s, i) => s + Number(i.vatAmount), 0)) : 0,
    deliveryFee: money(sub.deliveryFee),
    amountPaid: money(sub.total),
    currency: 'ZAR',
  };
  return tx.invoice.create({
    data: { invoiceNumber: snapshot.invoiceNumber, sequence: seq, vendorOrderId: sub.id, orderId: o.id, vendorId: v.id, vatRegistered: vat, snapshot: snapshot as unknown as Prisma.InputJsonValue },
  });
}

type Snapshot = {
  title: string; invoiceNumber: string; issuedAt: string; orderNumber: string; subOrderNumber: string;
  seller: { tradingName: string; registeredName: string; registrationNumber: string | null; vatRegistered: boolean; vatNumber: string | null; address: string };
  agentNote: string;
  buyer: { name: string; email: string; address: Record<string, string | null> | null };
  lines: { description: string; sku: string; quantity: number; unitPrice: number; discount: number; vatRate: number; vatAmount: number; total: number }[];
  goodsTotal: number; vatTotal: number; deliveryFee: number; amountPaid: number;
};

const R = (n: number) => `R ${n.toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/\u00a0/g, ' ')}`;

/** Renders the stored invoice snapshot as a PDF. */
export function renderInvoicePdf(invoice: Pick<Invoice, 'snapshot'>): Buffer {
  const s = invoice.snapshot as unknown as Snapshot;
  const doc = new PdfDoc();
  const L = 48;
  const RIGHT = 547;
  let y = 60;
  doc.text(L, y, s.title.toUpperCase(), { size: 18, bold: true });
  doc.text(RIGHT, y, s.invoiceNumber, { size: 12, bold: true, align: 'right' });
  y += 18;
  doc.text(RIGHT, y, `Date: ${s.issuedAt.slice(0, 10)}`, { size: 9, align: 'right' });
  doc.text(RIGHT, y + 12, `Order: ${s.subOrderNumber}`, { size: 9, align: 'right' });
  y += 30;
  doc.text(L, y, 'Seller', { size: 9, bold: true });
  doc.text(310, y, 'Buyer', { size: 9, bold: true });
  y += 13;
  const sellerLines = [s.seller.registeredName, `Trading as ${s.seller.tradingName}`, s.seller.registrationNumber ? `Reg. no. ${s.seller.registrationNumber}` : '', s.seller.vatRegistered ? `VAT no. ${s.seller.vatNumber ?? '[not on file]'}` : 'Not registered for VAT', s.seller.address].filter(Boolean);
  const addr = s.buyer.address ?? {};
  const buyerLines = [s.buyer.name, s.buyer.email, ...('collection' in addr ? [`Collect at: ${addr.collection}`] : [addr.line1, addr.line2, addr.suburb, addr.city, addr.province, addr.postalCode].filter(Boolean) as string[])];
  let ys = y;
  for (const t of sellerLines) ys = doc.paragraph(L, ys, t, 240, { size: 9 });
  let yb = y;
  for (const t of buyerLines) yb = doc.paragraph(310, yb, String(t), 237, { size: 9 });
  y = Math.max(ys, yb) + 14;

  const cols = s.seller.vatRegistered ? { qty: 300, unit: 370, disc: 425, vat: 480, total: RIGHT } : { qty: 340, unit: 410, disc: 470, vat: 0, total: RIGHT };
  doc.line(L, y, RIGHT, y);
  y += 13;
  doc.text(L, y, 'Description', { size: 9, bold: true });
  doc.text(cols.qty, y, 'Qty', { size: 9, bold: true, align: 'right' });
  doc.text(cols.unit, y, 'Unit price', { size: 9, bold: true, align: 'right' });
  doc.text(cols.disc, y, 'Discount', { size: 9, bold: true, align: 'right' });
  if (cols.vat) doc.text(cols.vat, y, 'VAT incl.', { size: 9, bold: true, align: 'right' });
  doc.text(cols.total, y, 'Total', { size: 9, bold: true, align: 'right' });
  y += 6;
  doc.line(L, y, RIGHT, y);
  y += 13;
  for (const l of s.lines) {
    if (y > 760) {
      doc.addPage();
      y = 60;
    }
    const yEnd = doc.paragraph(L, y, `${l.description} (${l.sku})`, cols.qty - L - 40, { size: 9 });
    doc.text(cols.qty, y, String(l.quantity), { size: 9, align: 'right' });
    doc.text(cols.unit, y, R(l.unitPrice), { size: 9, align: 'right' });
    doc.text(cols.disc, y, l.discount ? `-${R(l.discount)}` : '-', { size: 9, align: 'right' });
    if (cols.vat) doc.text(cols.vat, y, R(l.vatAmount), { size: 9, align: 'right' });
    doc.text(cols.total, y, R(l.total), { size: 9, align: 'right' });
    y = yEnd + 4;
  }
  doc.line(L, y, RIGHT, y);
  y += 16;
  const row = (label: string, value: string, bold = false) => {
    doc.text(430, y, label, { size: 9, bold, align: 'right' });
    doc.text(RIGHT, y, value, { size: 9, bold, align: 'right' });
    y += 14;
  };
  row('Goods total (incl. VAT where shown)', R(s.goodsTotal), true);
  if (s.seller.vatRegistered) row(`VAT included`, R(s.vatTotal));
  row('Delivery or collection fee (charged by Martify)', R(s.deliveryFee));
  row('Amount paid', R(s.amountPaid), true);
  y += 12;
  if (s.agentNote) y = doc.paragraph(L, y, s.agentNote, RIGHT - L, { size: 8 });
  doc.paragraph(L, y + 4, 'Prices are in South African rand. Paid by PayFast.', RIGHT - L, { size: 8 });
  return doc.toBuffer();
}

/** An invoice the caller may see: customer (own orders), vendor (own sub-orders) or staff. */
export async function findInvoice(id: string) {
  const where = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? { id } : { invoiceNumber: id };
  return prisma.invoice.findFirst({ where, include: { order: { include: { customer: true } } } });
}

export const invoiceView = (i: Invoice) => {
  const s = i.snapshot as unknown as Snapshot;
  return { id: i.id, invoiceNumber: i.invoiceNumber, title: s.title, issuedAt: i.issuedAt.toISOString(), orderNumber: s.orderNumber, subOrderNumber: s.subOrderNumber, vendorName: s.seller.tradingName, vatRegistered: i.vatRegistered, amount: s.amountPaid, vatTotal: s.vatTotal };
};
