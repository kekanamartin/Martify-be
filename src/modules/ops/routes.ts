import { perm, secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { forbidden } from '../../lib/errors';

/**
 * Location staff see only their assigned location. Module 1 provides the scoped
 * overview; the operational screens (receiving, sorting, collection...) arrive in Module 3.
 */
const r = secureRouter('/ops');

r.get('/warehouse', perm('warehouse.portal'), asyncHandler(async (req, res) => {
  const link = await prisma.warehouseStaff.findFirst({ where: { userId: req.user!.id }, include: { warehouse: { include: { province: true } } } });
  if (!link) throw forbidden('Your account is not assigned to a warehouse yet. Ask an administrator.');
  const w = link.warehouse;
  const [stock, locations] = await Promise.all([
    prisma.inventory.aggregate({ where: { warehouseId: w.id }, _sum: { quantityOnHand: true, quantityReserved: true, quantityDamaged: true }, _count: true }),
    prisma.storageLocation.count({ where: { warehouseId: w.id } }),
  ]);
  res.json({
    warehouse: { id: w.id, code: w.code, name: w.name, province: w.province.name, city: w.city, active: w.active },
    position: link.position,
    stock: { lines: stock._count, onHand: stock._sum.quantityOnHand ?? 0, reserved: stock._sum.quantityReserved ?? 0, damaged: stock._sum.quantityDamaged ?? 0 },
    storageLocations: locations,
  });
}));

r.get('/warehouse/inventory', perm('warehouse.portal'), asyncHandler(async (req, res) => {
  const link = await prisma.warehouseStaff.findFirst({ where: { userId: req.user!.id } });
  if (!link) throw forbidden('Your account is not assigned to a warehouse yet.');
  const rows = await prisma.inventory.findMany({
    where: { warehouseId: link.warehouseId },
    include: { product: { select: { name: true, sku: true, barcode: true, vendor: { select: { businessName: true } } } }, storageLocation: { select: { code: true } } },
    orderBy: { updatedAt: 'desc' },
    take: 500,
  });
  res.json({
    items: rows.map((i) => ({ id: i.id, product: i.product.name, sku: i.product.sku, barcode: i.product.barcode, vendor: i.product.vendor.businessName, location: i.storageLocation?.code ?? null, onHand: i.quantityOnHand, reserved: i.quantityReserved, damaged: i.quantityDamaged })),
  });
}));

r.get('/dc', perm('dc.portal'), asyncHandler(async (req, res) => {
  const link = await prisma.dcStaff.findFirst({ where: { userId: req.user!.id }, include: { dc: { include: { province: true, warehouse: { select: { code: true, name: true } } } } } });
  if (!link) throw forbidden('Your account is not assigned to a distribution centre yet. Ask an administrator.');
  const d = link.dc;
  res.json({ dc: { id: d.id, code: d.code, name: d.name, province: d.province.name, city: d.city, warehouse: d.warehouse }, position: link.position });
}));

r.get('/retail-point', perm('retailpoint.portal'), asyncHandler(async (req, res) => {
  const link = await prisma.retailPointStaff.findFirst({ where: { userId: req.user!.id }, include: { retailPoint: { include: { province: true } } } });
  if (!link) throw forbidden('Your account is not assigned to a Retail Point yet. Ask an administrator.');
  const p = link.retailPoint;
  res.json({ retailPoint: { id: p.id, code: p.code, name: p.name, province: p.province.name, city: p.city, address: p.address }, position: link.position });
}));

r.get('/delivery', perm('delivery.portal'), asyncHandler(async (req, res) => {
  const partner = await prisma.deliveryPartner.findUnique({ where: { userId: req.user!.id } });
  if (!partner) throw forbidden('Your account is not set up as a delivery partner yet.');
  // Assigned shipments are created by the delivery flow in Module 3.
  res.json({ partner: { id: partner.id, companyName: partner.companyName, vehicle: partner.vehicle, active: partner.active }, shipments: [] });
}));

export default r;
