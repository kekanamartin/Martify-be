/**
 * Roles and permissions (specification Section O). This file is the single source of
 * truth: the seed writes it to the roles / permissions / role_permissions tables, and
 * every route declares the permission it needs (see src/lib/router.ts).
 *
 * The Super Admin can change which permissions a role has from Staff and Permissions;
 * the database copy is what is enforced at runtime.
 */

export const ROLE_KEYS = [
  'SUPER_ADMIN',
  'MARKETPLACE_ADMIN',
  'FINANCE_ADMIN',
  'WAREHOUSE_MANAGER',
  'WAREHOUSE_PICKER',
  'WAREHOUSE_RECEIVER',
  'DC_MANAGER',
  'RETAIL_POINT_OPERATOR',
  'VENDOR',
  'DELIVERY_PARTNER',
  'CUSTOMER',
] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export const PERMISSIONS = {
  // Back office
  'admin.dashboard': { module: 'Admin', description: 'Open the admin dashboard' },
  'vendors.read': { module: 'Vendors', description: 'View vendor applications and profiles' },
  'vendors.review': { module: 'Vendors', description: 'Approve, reject or suspend vendors and review their documents' },
  'vendors.documents.read': { module: 'Vendors', description: 'Download vendor documents' },
  'vendors.bank.verify': { module: 'Vendors', description: 'Mark a vendor bank account as verified' },
  'catalogue.manage': { module: 'Catalogue', description: 'Create and edit categories and brands' },
  'products.read': { module: 'Catalogue', description: 'View every product, in any status' },
  'products.moderate': { module: 'Catalogue', description: 'Approve, reject, feature or archive products' },
  'customers.read': { module: 'Customers', description: 'View customer accounts' },
  'customers.manage': { module: 'Customers', description: 'Suspend or reactivate customer accounts' },
  'staff.read': { module: 'Staff', description: 'View staff accounts and roles' },
  'staff.manage': { module: 'Staff', description: 'Invite staff, change roles and role permissions' },
  'audit.read': { module: 'Governance', description: 'View the audit log' },
  'settings.read': { module: 'Settings', description: 'View commercial settings' },
  'settings.commercial.write': { module: 'Settings', description: 'Change commissions, fees, limits and payout rules' },
  'website.manage': { module: 'Settings', description: 'Change banners and homepage content' },
  'warehouses.read': { module: 'Logistics', description: 'View all warehouses, DCs and Retail Points' },
  'orders.read': { module: 'Orders', description: 'View every order, sub-order and its status history' },
  'orders.manage': { module: 'Orders', description: 'Change order statuses and cancel orders' },
  'payments.read': { module: 'Payments', description: 'View payments, PayFast notifications and refunds' },
  'payments.refund': { module: 'Payments', description: 'Send refunds to PayFast' },
  'promotions.manage': { module: 'Marketing', description: 'Create and edit coupons and promotions' },
  'reviews.moderate': { module: 'Reviews', description: 'Publish or reject customer reviews' },
  'support.manage': { module: 'Support', description: 'Reply to and close customer support tickets' },
  'notifications.manage': { module: 'Settings', description: 'Edit email and notification templates' },
  'retailpoints.manage': { module: 'Logistics', description: 'Add and edit Retail Points' },
  'reports.read': { module: 'Reports', description: 'View and export sales reports' },
  'privacy.manage': { module: 'Customers', description: 'Process customer data deletion requests' },
  // Location staff (scoped to their assigned location)
  'warehouse.portal': { module: 'Warehouse', description: 'Use the warehouse dashboard for the assigned warehouse' },
  'warehouse.inbound': { module: 'Warehouse', description: 'Receive vendor deliveries and stock transfers by scanning (own warehouse)' },
  'warehouse.fulfil': { module: 'Warehouse', description: 'Pick, pack and dispatch parcels (own warehouse)' },
  'warehouse.manage': { module: 'Warehouse', description: 'Adjust stock, manage bins, request transfers and print labels (own warehouse)' },
  'logistics.manage': { module: 'Logistics', description: 'Approve stock transfers, see every warehouse, DC and shipment, run the delivery simulator' },
  'returns.manage': { module: 'Logistics', description: 'Approve or reject customer returns' },
  'reports.inventory': { module: 'Reports', description: 'View and export inventory and logistics reports' },
  'dc.portal': { module: 'Distribution', description: 'Use the DC dashboard for the assigned distribution centre' },
  'retailpoint.portal': { module: 'Retail Points', description: 'Use the Retail Point dashboard for the assigned branch' },
  'delivery.portal': { module: 'Delivery', description: 'See shipments assigned to this delivery partner' },
  // Vendors (scoped to their own business)
  'vendor.portal': { module: 'Vendor', description: 'Use Vendor Central for the own business' },
  'vendor.products.write': { module: 'Vendor', description: 'Add and edit own products and stock (approved vendors only)' },
  'vendor.orders': { module: 'Vendor', description: 'See and process the own sub-orders, reviews and sales reports' },
  // Money (Module 4A)
  'finance.read': { module: 'Finance', description: 'View wallets, the ledger, payouts, refunds and the reconciliation' },
  'finance.manage': { module: 'Finance', description: 'Review and approve payouts, run reconciliation, send and decide refunds, adjust the Martify wallet' },
  'commission.manage': { module: 'Finance', description: 'Change commission rules and Retail Point fees' },
  'vendor.finance': { module: 'Vendor', description: 'See the own wallet, commissions, payouts and refunds' },
  'earnings.self': { module: 'Delivery', description: 'See the own earnings (Retail Point and delivery partner)' },
  'integrations.read': { module: 'Settings', description: 'See the API integrations page, webhook events and logs (keys stay masked)' },
  'integrations.manage': { module: 'Settings', description: 'Create and revoke API clients and retry failed webhook handling' },
  // Customers (own account)
  'account.self': { module: 'Account', description: 'Manage the own profile and addresses' },
  'wallet.self': { module: 'Account', description: 'See and use the own wallet' },
} as const;
export type PermissionKey = keyof typeof PERMISSIONS;

const ALL = Object.keys(PERMISSIONS) as PermissionKey[];

export const ROLES: Record<RoleKey, { name: string; description: string; isStaff: boolean; permissions: PermissionKey[] }> = {
  SUPER_ADMIN: { name: 'Super Admin', description: 'All modules', isStaff: true, permissions: ALL },
  MARKETPLACE_ADMIN: {
    name: 'Marketplace Admin',
    description: 'Products, vendors, orders',
    isStaff: true,
    permissions: [
      'admin.dashboard', 'vendors.read', 'vendors.review', 'vendors.documents.read', 'catalogue.manage', 'products.read',
      'products.moderate', 'customers.read', 'customers.manage', 'website.manage', 'settings.read', 'warehouses.read',
      'orders.read', 'orders.manage', 'payments.read', 'promotions.manage', 'reviews.moderate', 'support.manage',
      'notifications.manage', 'retailpoints.manage', 'reports.read', 'privacy.manage',
      'logistics.manage', 'returns.manage', 'reports.inventory', 'finance.read', 'integrations.read',
    ],
  },
  FINANCE_ADMIN: {
    name: 'Finance Admin',
    description: 'Payments, wallets, payouts',
    isStaff: true,
    permissions: [
      'admin.dashboard', 'vendors.read', 'vendors.documents.read', 'vendors.bank.verify', 'settings.read', 'settings.commercial.write',
      'orders.read', 'payments.read', 'payments.refund', 'reports.read', 'reports.inventory', 'finance.read', 'finance.manage', 'commission.manage', 'returns.manage', 'integrations.read',
    ],
  },
  WAREHOUSE_MANAGER: { name: 'Warehouse Manager', description: 'Assigned warehouse', isStaff: true, permissions: ['warehouse.portal', 'warehouse.inbound', 'warehouse.fulfil', 'warehouse.manage', 'reports.inventory'] },
  WAREHOUSE_PICKER: { name: 'Warehouse Picker / Packer', description: 'Picks and packs in the assigned warehouse', isStaff: true, permissions: ['warehouse.portal', 'warehouse.fulfil'] },
  WAREHOUSE_RECEIVER: { name: 'Warehouse Receiver', description: 'Receives deliveries in the assigned warehouse', isStaff: true, permissions: ['warehouse.portal', 'warehouse.inbound'] },
  DC_MANAGER: { name: 'DC Manager', description: 'Assigned distribution centre', isStaff: true, permissions: ['dc.portal', 'reports.inventory'] },
  RETAIL_POINT_OPERATOR: { name: 'Retail Point Operator', description: 'Assigned branch', isStaff: true, permissions: ['retailpoint.portal', 'reports.inventory', 'earnings.self'] },
  VENDOR: { name: 'Vendor', description: 'Own products and orders', isStaff: false, permissions: ['vendor.portal', 'vendor.products.write', 'vendor.orders', 'vendor.finance'] },
  DELIVERY_PARTNER: { name: 'Delivery Partner', description: 'Assigned shipments', isStaff: false, permissions: ['delivery.portal', 'earnings.self'] },
  CUSTOMER: { name: 'Customer', description: 'Own profile and orders', isStaff: false, permissions: ['account.self', 'wallet.self'] },
};

/** Roles whose accounts always sign in with a second factor. */
export const STAFF_ROLES = ROLE_KEYS.filter((r) => ROLES[r].isStaff);
