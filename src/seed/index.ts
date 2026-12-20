import { recalcProductRatings } from '../modules/commerce/marketing';
import bcrypt from 'bcryptjs';
import type { PrismaClient } from '@prisma/client';
import { encrypt } from '../lib/crypto';
import { PERMISSIONS, ROLES, ROLE_KEYS } from '../rbac/permissions';
import { ensureSettings } from '../services/settings';
import { ensureTemplates } from '../services/notifications';
import { seedLogistics } from './logistics';
import { seedCommissionRules } from './finance';
import { CATEGORIES, COUPONS, CUSTOMER_ADDRESSES, PRODUCTS, PROMOTIONS, PROVINCES, RETAIL_POINTS, SEED_PASSWORD, USERS, VENDORS } from './data';

/** Roles, permissions and settings: needed in every environment (production too). */
export async function seedReference(prisma: PrismaClient) {
  const known = new Set((await prisma.permission.findMany({ select: { key: true } })).map((p) => p.key));
  const added = new Set<string>();
  for (const [key, p] of Object.entries(PERMISSIONS)) {
    if (!known.has(key)) added.add(key);
    await prisma.permission.upsert({ where: { key }, update: { module: p.module, description: p.description }, create: { key, module: p.module, description: p.description } });
  }
  const perms = await prisma.permission.findMany();
  for (const key of ROLE_KEYS) {
    const def = ROLES[key];
    const role = await prisma.role.upsert({ where: { key }, update: { name: def.name, description: def.description, isStaff: def.isStaff }, create: { key, name: def.name, description: def.description, isStaff: def.isStaff } });
    // Only fill in permissions for a role that has none yet, so the Super Admin's edits survive a re-seed.
    // The Super Admin role always gets every permission.
    const existing = await prisma.rolePermission.count({ where: { roleId: role.id } });
    // Permissions that did not exist before this seed (added by a new module) are granted to
    // their default roles too, without touching anything the Super Admin changed.
    const grant = existing === 0 || key === 'SUPER_ADMIN' ? def.permissions : def.permissions.filter((pk) => added.has(pk));
    if (grant.length) {
      await prisma.rolePermission.createMany({
        data: grant.map((pk) => ({ roleId: role.id, permissionId: perms.find((p) => p.key === pk)!.id })),
        skipDuplicates: true,
      });
    }
  }
  await ensureSettings(prisma);
  await ensureTemplates(prisma as never);

  for (const p of PROVINCES) {
    const province = await prisma.province.upsert({ where: { code: p.code }, update: { name: p.name }, create: { code: p.code, name: p.name } });
    await prisma.warehouse.upsert({
      where: { code: `WH-${p.code}-01` },
      update: {},
      create: { code: `WH-${p.code}-01`, name: `${p.name} Warehouse`, provinceId: province.id, city: p.city, address: '[test location: address to be confirmed]' },
    });
    // One distribution centre per province, linked to that province's warehouse.
    const wh = await prisma.warehouse.findUniqueOrThrow({ where: { code: `WH-${p.code}-01` } });
    await prisma.distributionCentre.upsert({
      where: { code: `DC-${p.code}-01` },
      update: {},
      create: { code: `DC-${p.code}-01`, name: `${p.name} Distribution Centre`, provinceId: province.id, warehouseId: wh.id, city: p.city },
    });
  }

  for (const [i, c] of CATEGORIES.entries()) {
    const parent = await prisma.category.upsert({
      where: { slug: c.slug },
      update: {},
      create: { slug: c.slug, name: c.name, tagline: c.tagline, icon: c.icon, imageUrl: c.image ?? null, sortOrder: i },
    });
    for (const [j, [slug, name]] of c.subs.entries()) {
      await prisma.category.upsert({ where: { slug }, update: {}, create: { slug, name, parentId: parent.id, sortOrder: j } });
    }
  }
  await seedCommissionRules(prisma);
}

/** Fake users, vendors and products for development, demos and tests. Never run in production. */
export async function seedDemo(prisma: PrismaClient) {
  const gp = await prisma.province.findUniqueOrThrow({ where: { code: 'GP' } });
  const gpWarehouse = await prisma.warehouse.findUniqueOrThrow({ where: { code: 'WH-GP-01' } });
  for (const code of ['A-01-01', 'A-01-02', 'B-02-01']) {
    await prisma.storageLocation.upsert({ where: { warehouseId_code: { warehouseId: gpWarehouse.id, code } }, update: {}, create: { warehouseId: gpWarehouse.id, code } });
  }
  const dc = await prisma.distributionCentre.upsert({
    where: { code: 'DC-GP-01' },
    update: {},
    create: { code: 'DC-GP-01', name: 'Johannesburg DC (test location)', provinceId: gp.id, warehouseId: gpWarehouse.id, city: 'Johannesburg' },
  });
  const kznWarehouse = await prisma.warehouse.findUniqueOrThrow({ where: { code: 'WH-KZN-01' } });
  await prisma.storageLocation.upsert({ where: { warehouseId_code: { warehouseId: kznWarehouse.id, code: 'A-01-01' } }, update: {}, create: { warehouseId: kznWarehouse.id, code: 'A-01-01' } });
  for (const p of RETAIL_POINTS) {
    const province = await prisma.province.findUniqueOrThrow({ where: { code: p.province } });
    const data = {
      name: p.name, provinceId: province.id, city: p.city, suburb: p.suburb, address: p.address, postalCode: p.postalCode, phone: p.phone,
      openingHours: p.openingHours, latitude: p.latitude, longitude: p.longitude, active: p.active ?? true,
    };
    await prisma.retailPoint.upsert({ where: { code: p.code }, update: data, create: { code: p.code, ...data } });
  }
  const rp = await prisma.retailPoint.findUniqueOrThrow({ where: { code: 'RP-GP-0001' } });

  const passwordHash = await bcrypt.hash(SEED_PASSWORD, 10);
  const ids: Record<string, string> = {};
  for (const u of USERS) {
    const role = await prisma.role.findUniqueOrThrow({ where: { key: u.role } });
    const user = await prisma.user.upsert({
      where: { email: u.email },
      update: {},
      create: {
        email: u.email,
        mobile: u.mobile,
        firstName: u.firstName,
        lastName: u.lastName,
        passwordHash,
        emailVerifiedAt: new Date(),
        mobileVerifiedAt: new Date(),
        termsAcceptedAt: new Date(),
        lastLoginAt: new Date(),
        twoFactorEnabled: role.isStaff,
      },
    });
    ids[u.key] = user.id;
    await prisma.userRole.upsert({ where: { userId_roleId: { userId: user.id, roleId: role.id } }, update: {}, create: { userId: user.id, roleId: role.id } });
    if (u.role === 'CUSTOMER') {
      const c = await prisma.customer.upsert({ where: { userId: user.id }, update: {}, create: { userId: user.id } });
      if ((await prisma.customerAddress.count({ where: { customerId: c.id } })) === 0) {
        await prisma.customerAddress.create({ data: { customerId: c.id, label: 'Home', recipient: 'Claire Bennett', phone: '+27820000011', line1: '12 Test Street', suburb: 'Rosebank', city: 'Johannesburg', province: 'Gauteng', postalCode: '2196', isDefault: true } });
      }
      for (const a of CUSTOMER_ADDRESSES) {
        if (!(await prisma.customerAddress.findFirst({ where: { customerId: c.id, label: a.label } }))) await prisma.customerAddress.create({ data: { customerId: c.id, ...a } });
      }
    }
  }
  await prisma.warehouseStaff.upsert({ where: { warehouseId_userId: { warehouseId: gpWarehouse.id, userId: ids.warehouse } }, update: {}, create: { warehouseId: gpWarehouse.id, userId: ids.warehouse } });
  await prisma.dcStaff.upsert({ where: { dcId_userId: { dcId: dc.id, userId: ids.dc } }, update: {}, create: { dcId: dc.id, userId: ids.dc } });
  await prisma.retailPointStaff.upsert({ where: { retailPointId_userId: { retailPointId: rp.id, userId: ids.retail } }, update: {}, create: { retailPointId: rp.id, userId: ids.retail } });
  await prisma.deliveryPartner.upsert({ where: { userId: ids.driver }, update: {}, create: { userId: ids.driver, companyName: 'Test Couriers', vehicle: 'Bakkie' } });

  const superId = ids.super;
  for (const [i, v] of VENDORS.entries()) {
    const owner = USERS.find((u) => u.key === v.ownerKey)!;
    const cat = await prisma.category.findUnique({ where: { slug: v.mainCategory } });
    const vendor = await prisma.vendor.upsert({
      where: { slug: v.slug },
      update: {},
      create: {
        applicationRef: `VND-2026-9000${i + 1}`,
        slug: v.slug,
        businessName: v.businessName,
        registeredName: v.registeredName,
        registrationNumber: v.registrationNumber,
        ownerName: `${owner.firstName} ${owner.lastName}`,
        contactPerson: `${owner.firstName} ${owner.lastName}`,
        email: owner.email,
        mobile: owner.mobile,
        addressLine1: '1 Test Road',
        city: v.city,
        province: v.province,
        postalCode: '2001',
        vatRegistered: v.vatRegistered,
        vatNumber: v.vatNumber ?? null,
        mainCategoryId: cat?.id,
        status: v.status,
        statusReason: v.statusReason ?? null,
        reviewedAt: v.status === 'PENDING' ? null : new Date(),
        reviewedById: v.status === 'PENDING' ? null : superId,
        tagline: v.tagline,
        about: v.about,
        coverUrl: v.cover,
        featured: v.featured,
        ownerUserId: ids[v.ownerKey],
        bankAccount: {
          create: {
            bankName: 'Test Bank',
            accountHolder: v.registeredName,
            accountType: 'Business cheque',
            accountNumberEncrypted: encrypt(`10000000${i + 1}`),
            accountLast4: `000${i + 1}`,
            branchCode: '250655',
            verified: v.bankVerified,
            verifiedAt: v.bankVerified ? new Date() : null,
          },
        },
        shipping: { create: {} },
        documents: {
          create: ['id', 'address', 'bank', 'cipc'].map((type) => ({
            type,
            storageKey: `private/seed/${v.slug}-${type}.pdf`,
            originalName: `${type}-sample.pdf`,
            mimeType: 'application/pdf',
            sizeBytes: 1024,
            status: v.status === 'PENDING' ? ('PENDING' as const) : ('APPROVED' as const),
          })),
        },
      },
    });

    for (const p of PRODUCTS.filter((x) => x.vendor === v.slug)) {
      const category = await prisma.category.findUniqueOrThrow({ where: { slug: p.category } });
      let brand = await prisma.brand.findUnique({ where: { name: p.brand } });
      brand ??= await prisma.brand.create({ data: { name: p.brand, slug: p.brand.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-'), status: 'APPROVED' } });
      const createdAt = new Date(Date.now() - p.daysAgo * 86400000);
      const exists = await prisma.product.findUnique({ where: { slug: p.slug } });
      if (exists) continue;
      const product = await prisma.product.create({
        data: {
          slug: p.slug,
          vendorId: vendor.id,
          categoryId: category.id,
          brandId: brand.id,
          name: p.name,
          description: p.description,
          highlights: p.highlights,
          specs: p.specs.map(([label, value]) => ({ label, value })),
          sku: p.sku,
          barcode: p.barcode ?? null,
          vatApplicable: v.vatRegistered,
          price: p.price,
          discountPrice: p.discountPrice ?? null,
          effectivePrice: p.discountPrice ?? p.price,
          stockQuantity: p.stock,
          weightKg: p.weightKg,
          lengthCm: p.dims[0],
          widthCm: p.dims[1],
          heightCm: p.dims[2],
          sizeBand: p.sizeBand,
          fulfilment: p.fulfilment,
          status: p.status,
          returnEligible: p.returnable ?? true,
          featured: p.featured ?? false,
          soldCount: p.sold,
          publishedAt: p.status === 'PUBLISHED' ? createdAt : null,
          createdAt,
          images: { create: p.images.map((url, k) => ({ url, sortOrder: k, alt: p.name })) },
        },
      });
      if (p.variants) {
        await prisma.productVariant.createMany({
          data: p.variants.options.map((o) => ({ productId: product.id, options: { [p.variants!.name]: o }, sku: `${p.sku}-${o.toUpperCase().replace(/[^A-Z0-9]+/g, '-')}` })),
        });
      }
      if (p.warehouseStock) {
        const loc = await prisma.storageLocation.findFirstOrThrow({ where: { warehouseId: gpWarehouse.id, code: 'A-01-01' } });
        await prisma.inventory.create({ data: { warehouseId: gpWarehouse.id, productId: product.id, storageLocationId: loc.id, quantityOnHand: p.warehouseStock } });
      }
      if (p.kznStock) {
        const loc = await prisma.storageLocation.findFirstOrThrow({ where: { warehouseId: kznWarehouse.id, code: 'A-01-01' } });
        await prisma.inventory.create({ data: { warehouseId: kznWarehouse.id, productId: product.id, storageLocationId: loc.id, quantityOnHand: p.kznStock } });
      }
    }
  }
  // Ratings and review counts only ever come from real published reviews. This also clears any made-up numbers from older seeds.
  await recalcProductRatings(prisma);
  await seedMarketing(prisma, superId);
  await seedLogistics(prisma);
  return ids;
}

/** Sample coupons and promotions (Module 2). Re-running the seed keeps them and restarts ended promotions. */
async function seedMarketing(prisma: PrismaClient, adminId: string) {
  const now = Date.now();
  const vendorId = async (slug?: string) => (slug ? (await prisma.vendor.findUniqueOrThrow({ where: { slug } })).id : null);
  for (const c of COUPONS) {
    if (await prisma.coupon.findUnique({ where: { code: c.code } })) continue;
    await prisma.coupon.create({
      data: {
        code: c.code, description: c.description, type: c.type, value: c.value, maxDiscount: 'maxDiscount' in c ? c.maxDiscount : null, minSpend: c.minSpend,
        startsAt: new Date(now + c.startDays * 86_400_000), endsAt: new Date(now + c.endDays * 86_400_000), usageLimit: c.usageLimit, perCustomerLimit: c.perCustomerLimit,
        fundedBy: c.fundedBy, vendorSharePct: 'vendorSharePct' in c ? c.vendorSharePct : null, vendorId: await vendorId('vendor' in c ? c.vendor : undefined), createdById: adminId,
      },
    });
  }
  for (const p of PROMOTIONS) {
    const startsAt = new Date(now + p.startHours * 3_600_000);
    const endsAt = new Date(now + p.endHours * 3_600_000);
    const existing = await prisma.promotion.findFirst({ where: { title: p.title } });
    if (existing) {
      if (existing.endsAt.getTime() < now) await prisma.promotion.update({ where: { id: existing.id }, data: { startsAt, endsAt, active: true } });
      continue;
    }
    const vId = await vendorId('vendor' in p ? p.vendor : undefined);
    const items = [];
    for (const it of p.items) {
      const product = await prisma.product.findUniqueOrThrow({ where: { slug: it.product } });
      items.push({ productId: product.id, promoPrice: it.promoPrice, stockLimit: 'stockLimit' in it ? it.stockLimit : null });
    }
    await prisma.promotion.create({
      data: { type: p.type, title: p.title, startsAt, endsAt, vendorId: vId, fundedBy: vId ? 'VENDOR' : ('fundedBy' in p ? p.fundedBy : 'MARTIFY'), createdById: adminId, items: { create: items } },
    });
  }
}
