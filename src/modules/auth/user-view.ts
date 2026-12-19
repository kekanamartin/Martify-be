import { prisma } from '../../lib/prisma';
import { STAFF_ROLES, type RoleKey } from '../../rbac/permissions';

/** The signed-in user as the frontend sees it (no secrets). */
export async function userView(userId: string) {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: {
      roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } },
      vendorsOwned: { select: { id: true, slug: true, businessName: true, status: true, applicationRef: true } },
      warehouseStaff: { include: { warehouse: { select: { id: true, code: true, name: true } } } },
      dcStaff: { include: { dc: { select: { id: true, code: true, name: true } } } },
      retailPointStaff: { include: { retailPoint: { select: { id: true, code: true, name: true } } } },
    },
  });
  const roles = u.roles.map((r) => r.role.key as RoleKey);
  const permissions = [...new Set(u.roles.flatMap((r) => r.role.permissions.map((p) => p.permission.key)))].sort();
  const vendor = u.vendorsOwned[0];
  return {
    id: u.id,
    email: u.email,
    mobile: u.mobile,
    firstName: u.firstName,
    lastName: u.lastName,
    roles,
    roleNames: u.roles.map((r) => r.role.name),
    permissions,
    isStaff: roles.some((r) => STAFF_ROLES.includes(r)),
    emailVerified: Boolean(u.emailVerifiedAt),
    mobileVerified: Boolean(u.mobileVerifiedAt),
    twoFactorEnabled: u.twoFactorEnabled || roles.some((r) => STAFF_ROLES.includes(r)),
    mustChangePassword: u.mustChangePassword,
    marketingConsent: u.marketingConsent,
    createdAt: u.createdAt,
    vendor: vendor ? { id: vendor.id, slug: vendor.slug, name: vendor.businessName, status: vendor.status, applicationRef: vendor.applicationRef } : null,
    assignments: {
      warehouses: u.warehouseStaff.map((s) => s.warehouse),
      distributionCentres: u.dcStaff.map((s) => s.dc),
      retailPoints: u.retailPointStaff.map((s) => s.retailPoint),
    },
  };
}
