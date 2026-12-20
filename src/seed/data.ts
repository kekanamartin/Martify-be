/**
 * Seed data for local development, demos and tests. Every account is fake and uses
 * the .test domain (reserved, never delivers mail). Never load this into production.
 */

/** Same fake password for every seeded account. Listed in README.md. */
export const SEED_PASSWORD = 'Martify#Test2026';

export const PROVINCES = [
  { code: 'GP', name: 'Gauteng', city: 'Midrand' },
  { code: 'LP', name: 'Limpopo', city: 'Polokwane' },
  { code: 'MP', name: 'Mpumalanga', city: 'Mbombela' },
  { code: 'KZN', name: 'KwaZulu-Natal', city: 'Durban' },
  { code: 'WC', name: 'Western Cape', city: 'Cape Town' },
  { code: 'EC', name: 'Eastern Cape', city: 'Gqeberha' },
  { code: 'FS', name: 'Free State', city: 'Bloemfontein' },
  { code: 'NW', name: 'North West', city: 'Rustenburg' },
  { code: 'NC', name: 'Northern Cape', city: 'Kimberley' },
];

/** The 14 starting categories (specification B4) with a few subcategories each. */
export const CATEGORIES: { slug: string; name: string; tagline: string; icon: string; image?: string; subs: [string, string][] }[] = [
  { slug: 'appliances', name: 'Appliances', tagline: 'Kettles, small kitchen appliances and more', icon: 'kitchen', image: '/images/interest_kitchen.jpg', subs: [['small-appliances', 'Small Appliances'], ['large-appliances', 'Large Appliances']] },
  { slug: 'electronics', name: 'Electronics', tagline: 'Headphones, speakers and desk tech', icon: 'headphones', image: '/images/interest_electronics.jpg', subs: [['audio', 'Audio'], ['speakers', 'Speakers'], ['accessories', 'Accessories']] },
  { slug: 'home-and-kitchen', name: 'Home and Kitchen', tagline: 'Stoneware, linens, coffee gear and warm lighting', icon: 'chair', image: '/images/interest_home_living.jpg', subs: [['tableware', 'Ceramics and Tableware'], ['textiles', 'Linens and Textiles'], ['coffee', 'Coffee and Tea'], ['lighting', 'Lighting']] },
  { slug: 'cleaning-equipment', name: 'Cleaning Equipment', tagline: 'Commercial and home cleaning', icon: 'cleaning_services', subs: [['cleaning-kits', 'Cleaning Kits']] },
  { slug: 'packaging-materials', name: 'Packaging Materials', tagline: 'Boxes, tape and mailers', icon: 'package_2', subs: [['boxes', 'Boxes and Cartons']] },
  { slug: 'tools-and-hardware', name: 'Tools and Hardware', tagline: 'Power tools and hand tools', icon: 'construction', subs: [['power-tools', 'Power Tools'], ['hand-tools', 'Hand Tools']] },
  { slug: 'furniture', name: 'Furniture', tagline: 'Home and office furniture', icon: 'weekend', subs: [['office-furniture', 'Office Furniture']] },
  { slug: 'office-supplies', name: 'Office Supplies', tagline: 'Desk essentials and stationery', icon: 'desk', subs: [] },
  { slug: 'garden-and-outdoor', name: 'Garden and Outdoor', tagline: 'Braai, garden and patio', icon: 'yard', subs: [['braai', 'Braai and Outdoor Cooking']] },
  { slug: 'automotive', name: 'Automotive', tagline: 'Car care and accessories', icon: 'directions_car', subs: [['car-accessories', 'Car Accessories']] },
  { slug: 'personal-care', name: 'Personal Care', tagline: 'Grooming and wellness', icon: 'spa', subs: [] },
  { slug: 'baby-and-kids', name: 'Baby and Kids', tagline: 'Toys, nursery and school', icon: 'child_care', subs: [['toys', 'Toys']] },
  { slug: 'sports-and-leisure', name: 'Sports and Leisure', tagline: 'Fitness, outdoors and hobbies', icon: 'sports_soccer', subs: [] },
  { slug: 'fashion-and-accessories', name: 'Fashion and Accessories', tagline: 'Leather bags and everyday staples', icon: 'checkroom', image: '/images/interest_fashion.jpg', subs: [['bags', 'Bags and Totes'], ['scarves', 'Scarves and Wraps'], ['wallets', 'Wallets']] },
];

export interface SeedUser {
  key: string;
  email: string;
  firstName: string;
  lastName: string;
  mobile: string;
  role: string;
}

export const USERS: SeedUser[] = [
  { key: 'super', email: 'superadmin@martify.test', firstName: 'Sipho', lastName: 'Admin', mobile: '+27820000001', role: 'SUPER_ADMIN' },
  { key: 'marketplace', email: 'marketplace.admin@martify.test', firstName: 'Lerato', lastName: 'Marketplace', mobile: '+27820000002', role: 'MARKETPLACE_ADMIN' },
  { key: 'finance', email: 'finance.admin@martify.test', firstName: 'Johan', lastName: 'Finance', mobile: '+27820000003', role: 'FINANCE_ADMIN' },
  { key: 'warehouse', email: 'warehouse.gp@martify.test', firstName: 'Ayanda', lastName: 'Warehouse', mobile: '+27820000004', role: 'WAREHOUSE_MANAGER' },
  { key: 'dc', email: 'dc.gp@martify.test', firstName: 'Pieter', lastName: 'Distribution', mobile: '+27820000005', role: 'DC_MANAGER' },
  { key: 'retail', email: 'retailpoint.rosebank@martify.test', firstName: 'Naledi', lastName: 'Operator', mobile: '+27820000006', role: 'RETAIL_POINT_OPERATOR' },
  { key: 'vendorApproved', email: 'vendor.ubuntu@martify.test', firstName: 'Thabo', lastName: 'Mokoena', mobile: '+27820000007', role: 'VENDOR' },
  { key: 'vendorPending', email: 'vendor.kiln@martify.test', firstName: 'Anika', lastName: 'Botha', mobile: '+27820000008', role: 'VENDOR' },
  { key: 'vendorSuspended', email: 'vendor.tanner@martify.test', firstName: 'Kabelo', lastName: 'Dlamini', mobile: '+27820000009', role: 'VENDOR' },
  { key: 'driver', email: 'driver@martify.test', firstName: 'Musa', lastName: 'Driver', mobile: '+27820000010', role: 'DELIVERY_PARTNER' },
  { key: 'customer', email: 'customer@martify.test', firstName: 'Claire', lastName: 'Bennett', mobile: '+27820000011', role: 'CUSTOMER' },
  // Module 2: two more approved vendors, so a cart with three vendors can be tested.
  { key: 'vendorKaroo', email: 'vendor.karoo@martify.test', firstName: 'Zanele', lastName: 'Khumalo', mobile: '+27820000012', role: 'VENDOR' },
  { key: 'vendorCoastal', email: 'vendor.coastal@martify.test', firstName: 'Riaan', lastName: 'Naidoo', mobile: '+27820000013', role: 'VENDOR' },
];

export interface SeedVendor {
  ownerKey: string;
  slug: string;
  businessName: string;
  registeredName: string;
  registrationNumber: string;
  status: 'APPROVED' | 'PENDING' | 'SUSPENDED';
  statusReason?: string;
  city: string;
  province: string;
  vatRegistered: boolean;
  vatNumber?: string;
  bankVerified: boolean;
  featured: boolean;
  tagline: string;
  about: string;
  cover: string;
  mainCategory: string;
}

export const VENDORS: SeedVendor[] = [
  {
    ownerKey: 'vendorApproved', slug: 'ubuntu-home-and-tech', businessName: 'Ubuntu Home & Tech', registeredName: 'Ubuntu Home and Tech (Pty) Ltd', registrationNumber: '2019/482215/07',
    status: 'APPROVED', city: 'Johannesburg', province: 'Gauteng', vatRegistered: true, vatNumber: '4510298871', bankVerified: true, featured: true,
    tagline: 'Everyday tech, homeware and tools from Braamfontein.', about: 'A family-run general store selling audio gear, homeware, tools and household essentials to customers across South Africa.',
    cover: '/images/hero_marketplace.jpg', mainCategory: 'electronics',
  },
  {
    ownerKey: 'vendorPending', slug: 'kiln-and-meadow', businessName: 'Kiln & Meadow', registeredName: 'Kiln and Meadow Studio CC', registrationNumber: '2021/118734/23',
    status: 'PENDING', city: 'Cape Town', province: 'Western Cape', vatRegistered: false, bankVerified: false, featured: false,
    tagline: 'Small-batch stoneware from Woodstock.', about: 'A two-person ceramics studio making speckled stoneware and vases by hand.', cover: '/images/interest_home_living.jpg', mainCategory: 'home-and-kitchen',
  },
  {
    ownerKey: 'vendorSuspended', slug: 'tanner-and-oak', businessName: 'Tanner & Oak', registeredName: 'Tanner and Oak Leather (Pty) Ltd', registrationNumber: '2020/556120/07',
    status: 'SUSPENDED', statusReason: 'Proof of address expired. Upload a new document to reopen the store.', city: 'Johannesburg', province: 'Gauteng', vatRegistered: false, bankVerified: true, featured: false,
    tagline: 'Full-grain leather, stitched in Maboneng.', about: 'Market totes, wallets and belts from full-grain South African leather.', cover: '/images/interest_fashion.jpg', mainCategory: 'fashion-and-accessories',
  },
  {
    // Not VAT registered: its invoices show no VAT.
    ownerKey: 'vendorKaroo', slug: 'karoo-craft-co', businessName: 'Karoo Craft Co.', registeredName: 'Karoo Craft Co CC', registrationNumber: '2022/301877/23',
    status: 'APPROVED', city: 'Stellenbosch', province: 'Western Cape', vatRegistered: false, bankVerified: true, featured: false,
    tagline: 'Outdoor and home goods made in the Western Cape.', about: 'A small workshop making braai gear, garden tools and linens for South African homes.',
    cover: '/images/interest_home_living.jpg', mainCategory: 'garden-and-outdoor',
  },
  {
    // VAT registered, with stock in the Gauteng and KwaZulu-Natal warehouses.
    ownerKey: 'vendorCoastal', slug: 'coastal-office-supply', businessName: 'Coastal Office Supply', registeredName: 'Coastal Office Supply (Pty) Ltd', registrationNumber: '2018/224510/07',
    status: 'APPROVED', city: 'Durban', province: 'KwaZulu-Natal', vatRegistered: true, vatNumber: '4730112458', bankVerified: true, featured: false,
    tagline: 'Office, packaging and cleaning supplies from Durban.', about: 'Stationery, packaging and cleaning stock for homes and small businesses, shipped from our warehouses.',
    cover: '/images/hero_marketplace.jpg', mainCategory: 'office-supplies',
  },
];

export interface SeedProduct {
  vendor: string;
  slug: string;
  name: string;
  category: string;
  brand: string;
  sku: string;
  barcode?: string;
  price: number;
  discountPrice?: number;
  stock: number;
  sold: number;
  rating: number;
  reviews: number;
  weightKg: number;
  dims: [number, number, number];
  sizeBand: 'SMALL' | 'MEDIUM' | 'LARGE';
  fulfilment: 'VENDOR' | 'WAREHOUSE';
  status: 'PUBLISHED' | 'PENDING_REVIEW' | 'DRAFT';
  featured?: boolean;
  returnable?: boolean;
  daysAgo: number;
  images: string[];
  description: string;
  highlights: string[];
  specs: [string, string][];
  variants?: { name: string; options: string[] };
  warehouseStock?: number;
  /** Extra stock in the KwaZulu-Natal warehouse. */
  kznStock?: number;
}

export const PRODUCTS: SeedProduct[] = [
  { vendor: 'ubuntu-home-and-tech', slug: 'studio-anc-wireless-headphones', name: 'Studio ANC Wireless Headphones', category: 'audio', brand: 'Klang', sku: 'UHT-ANC-001', barcode: '6009801234561', price: 3299, discountPrice: 2399, stock: 14, warehouseStock: 42, sold: 1840, rating: 4.9, reviews: 218, weightKg: 0.6, dims: [20, 18, 8], sizeBand: 'SMALL', fulfilment: 'WAREHOUSE', status: 'PUBLISHED', featured: true, daysAgo: 60, images: ['/images/deal_headphones.jpg', '/images/interest_electronics.jpg'], description: 'Closed-back wireless headphones with adaptive noise cancelling, tuned for long listening sessions. Memory-foam ear cushions, a 40-hour battery and USB-C audio.', highlights: ['Adaptive noise cancelling', '40 hours of battery with ANC on', 'USB-C audio and 3.5 mm cable included'], specs: [['Battery life', '40 hours (ANC on)'], ['Connectivity', 'Bluetooth 5.3, USB-C, 3.5 mm'], ['Weight', '254 g']], variants: { name: 'Finish', options: ['Midnight Cobalt', 'Sand', 'Graphite'] } },
  { vendor: 'ubuntu-home-and-tech', slug: 'roomsync-compact-speaker', name: 'RoomSync Compact Speaker', category: 'speakers', brand: 'Klang', sku: 'UHT-SPK-RSC', barcode: '6009801234585', price: 2529, discountPrice: 2149, stock: 31, sold: 980, rating: 4.7, reviews: 143, weightKg: 1.2, dims: [18, 12, 12], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', featured: true, daysAgo: 45, images: ['/images/prod_speaker.jpg'], description: 'A compact Wi-Fi and Bluetooth speaker with room-filling sound, multi-room pairing and a fabric finish that suits any shelf.', highlights: ['Multi-room pairing', '12-hour battery', 'Splash resistant'], specs: [['Battery', '12 hours'], ['Water resistance', 'IPX4']], variants: { name: 'Colour', options: ['Midnight', 'Chalk'] } },
  { vendor: 'ubuntu-home-and-tech', slug: 'studio-headphones-and-stand-bundle', name: 'Studio Headphones and Aluminium Stand Bundle', category: 'accessories', brand: 'Klang', sku: 'UHT-BND-STD', barcode: '6009801234677', price: 3699, discountPrice: 2899, stock: 7, sold: 210, rating: 4.8, reviews: 64, weightKg: 1.3, dims: [30, 22, 14], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 20, returnable: false, images: ['/images/interest_electronics.jpg', '/images/deal_headphones.jpg'], description: 'Our Studio ANC headphones with a machined aluminium desk stand and a braided USB-C cable, in one gift-ready box.', highlights: ['Studio ANC headphones', 'Machined aluminium stand', 'Braided USB-C cable'], specs: [['Stand height', '28 cm']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'speckled-stoneware-set-4-pc', name: 'Speckled Stoneware Set (4-Pc)', category: 'tableware', brand: 'Ubuntu Home', sku: 'UHT-STW-4PC', barcode: '6009801234578', price: 1449, discountPrice: 1149, stock: 18, sold: 920, rating: 4.8, reviews: 94, weightKg: 3.2, dims: [30, 30, 15], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', featured: true, daysAgo: 90, images: ['/images/deal_ceramic_set.jpg'], description: 'Four hand-glazed speckled stoneware plates and bowls, dishwasher and microwave safe, packed in recycled cardboard.', highlights: ['Dishwasher and microwave safe', 'Hand glazed', 'Set of four'], specs: [['Material', 'Stoneware'], ['Pieces', '4']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'waffle-organic-cotton-throw', name: 'Waffle Organic Cotton Throw', category: 'textiles', brand: 'Ubuntu Home', sku: 'UHT-THR-WAF', barcode: '6009801234592', price: 899, stock: 64, sold: 2210, rating: 4.9, reviews: 310, weightKg: 1.1, dims: [35, 25, 8], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 120, images: ['/images/deal_linen_throw.jpg'], description: 'A soft waffle-weave throw in GOTS-certified organic cotton, woven in KwaZulu-Natal. Generous 130 × 180 cm size.', highlights: ['Organic cotton', '130 × 180 cm', 'Machine washable'], specs: [['Size', '130 × 180 cm']], variants: { name: 'Colour', options: ['Oat', 'Charcoal'] } },
  { vendor: 'ubuntu-home-and-tech', slug: 'architectural-led-desk-lamp', name: 'Architectural LED Desk Lamp', category: 'lighting', brand: 'Atelier Brass', sku: 'UHT-LMP-ARC', barcode: '6009801234608', price: 2149, discountPrice: 1599, stock: 9, sold: 410, rating: 4.6, reviews: 51, weightKg: 2.4, dims: [50, 20, 20], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 30, images: ['/images/deal_desk_lamp.jpg'], description: 'A dimmable LED desk lamp in brushed brass and powder-coated steel, with an adjustable arm and warm-to-cool light.', highlights: ['Dimmable', 'Warm to cool light', 'Brushed brass finish'], specs: [['Power', '9 W LED']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'precision-pour-over-kettle', name: 'Precision Pour-Over Kettle', category: 'small-appliances', brand: 'Hearth & Brew', sku: 'UHT-KTL-PPO', barcode: '6009801234615', price: 1749, stock: 27, sold: 760, rating: 4.9, reviews: 189, weightKg: 1.4, dims: [30, 18, 20], sizeBand: 'SMALL', fulfilment: 'WAREHOUSE', warehouseStock: 20, status: 'PUBLISHED', featured: true, daysAgo: 10, images: ['/images/prod_kettle.jpg', '/images/interest_kitchen.jpg'], description: 'A gooseneck electric kettle with temperature control to the degree, a keep-warm mode and a 1-litre capacity for pour-over coffee.', highlights: ['Temperature control', 'Keep-warm mode', '1 litre'], specs: [['Capacity', '1 L'], ['Power', '1200 W']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'fluted-stoneware-vase', name: 'Fluted Stoneware Vase', category: 'tableware', brand: 'Ubuntu Home', sku: 'UHT-VAS-FLT', barcode: '6009801234622', price: 749, stock: 22, sold: 270, rating: 4.7, reviews: 38, weightKg: 1.6, dims: [28, 18, 18], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 5, images: ['/images/prod_vase.jpg'], description: 'A fluted stoneware vase with a matte glaze, made in small batches. Watertight for fresh flowers.', highlights: ['Matte glaze', 'Watertight', '28 cm tall'], specs: [['Height', '28 cm']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'walnut-coffee-station-set', name: 'Walnut Coffee Station Set', category: 'coffee', brand: 'Hearth & Brew', sku: 'UHT-CFE-WAL', barcode: '6009801234639', price: 1499, discountPrice: 1299, stock: 11, sold: 150, rating: 4.8, reviews: 22, weightKg: 2.8, dims: [45, 25, 15], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 3, images: ['/images/interest_kitchen.jpg'], description: 'A solid walnut coffee station with a dripper stand, scale tray and storage for filters. Finished with food-safe oil.', highlights: ['Solid walnut', 'Food-safe oil finish'], specs: [['Material', 'Walnut']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'oak-serving-tray-and-linen-napkins', name: 'Oak Serving Tray and Linen Napkin Set', category: 'textiles', brand: 'Ubuntu Home', sku: 'UHT-TRY-OAK', barcode: '6009801234646', price: 989, stock: 19, sold: 120, rating: 4.6, reviews: 17, weightKg: 1.9, dims: [48, 33, 6], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 70, images: ['/images/interest_home_living.jpg'], description: 'An oiled oak serving tray with four stonewashed linen napkins, ready to gift.', highlights: ['Oiled oak tray', 'Four linen napkins'], specs: [['Tray size', '48 × 33 cm']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'cordless-drill-driver-18v', name: 'Cordless Drill Driver 18 V', category: 'power-tools', brand: 'Ubuntu Tools', sku: 'UHT-DRL-18V', barcode: '6009801234653', price: 1899, discountPrice: 1599, stock: 25, sold: 340, rating: 4.5, reviews: 41, weightKg: 2.1, dims: [32, 28, 10], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 15, images: ['/images/hero_marketplace.jpg'], description: 'A compact 18 V cordless drill driver with two batteries, a fast charger and a 13 mm keyless chuck, for DIY and light trade work.', highlights: ['Two 2.0 Ah batteries', '13 mm keyless chuck', '21 torque settings'], specs: [['Voltage', '18 V'], ['Chuck', '13 mm']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'microfibre-cleaning-kit', name: 'Microfibre Cleaning Kit (12 Pieces)', category: 'cleaning-kits', brand: 'Ubuntu Home', sku: 'UHT-CLN-MF12', barcode: '6009801234660', price: 349, stock: 80, sold: 610, rating: 4.4, reviews: 72, weightKg: 0.8, dims: [30, 20, 10], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 40, images: ['/images/interest_home_living.jpg'], description: 'Twelve colour-coded microfibre cloths, a spray bottle and a scrub pad for streak-free cleaning at home or the office.', highlights: ['Colour-coded cloths', 'Machine washable'], specs: [['Pieces', '12']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'heavy-duty-shipping-boxes-20', name: 'Heavy-Duty Shipping Boxes (Pack of 20)', category: 'boxes', brand: 'Ubuntu Pack', sku: 'UHT-BOX-HD20', price: 279, stock: 120, sold: 95, rating: 4.3, reviews: 12, weightKg: 4, dims: [45, 35, 10], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 8, images: ['/images/hero_marketplace.jpg'], description: 'Twenty double-wall corrugated boxes (40 × 30 × 30 cm) for shipping and moving. Delivered flat.', highlights: ['Double-wall cardboard', 'Delivered flat'], specs: [['Box size', '40 × 30 × 30 cm']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'ergonomic-mesh-office-chair', name: 'Ergonomic Mesh Office Chair', category: 'office-furniture', brand: 'Ubuntu Office', sku: 'UHT-CHR-MSH', barcode: '6009801234684', price: 3499, discountPrice: 2999, stock: 6, sold: 58, rating: 4.6, reviews: 19, weightKg: 22, dims: [70, 65, 40], sizeBand: 'LARGE', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 25, images: ['/images/interest_home_living.jpg'], description: 'A breathable mesh office chair with adjustable lumbar support, 3D armrests and a 120 kg rated gas lift. Home delivery only because of its size.', highlights: ['Adjustable lumbar support', '3D armrests', '120 kg rated'], specs: [['Max load', '120 kg']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'stainless-steel-braai-tool-set', name: 'Stainless Steel Braai Tool Set', category: 'braai', brand: 'Ubuntu Outdoor', sku: 'UHT-BRA-SET', barcode: '6009801234691', price: 599, stock: 45, sold: 430, rating: 4.7, reviews: 66, weightKg: 1.5, dims: [50, 15, 8], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 2, images: ['/images/interest_kitchen.jpg'], description: 'Tongs, spatula, fork and basting brush in brushed stainless steel with hardwood handles, in a canvas roll.', highlights: ['Stainless steel', 'Hardwood handles', 'Canvas roll'], specs: [['Pieces', '4']] },
  { vendor: 'ubuntu-home-and-tech', slug: 'car-dashboard-phone-mount', name: 'Car Dashboard Phone Mount', category: 'car-accessories', brand: 'Ubuntu Auto', sku: 'UHT-CAR-MNT', price: 249, stock: 60, sold: 0, rating: 0, reviews: 0, weightKg: 0.3, dims: [15, 10, 8], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PENDING_REVIEW', daysAgo: 1, images: ['/images/hero_marketplace.jpg'], description: 'A one-hand magnetic phone mount for the dashboard or air vent, with a strong suction base and 360° rotation.', highlights: ['Magnetic', '360° rotation'], specs: [] },
  { vendor: 'ubuntu-home-and-tech', slug: 'wooden-building-blocks-100', name: 'Wooden Building Blocks (100 Pieces)', category: 'toys', brand: 'Ubuntu Kids', sku: 'UHT-TOY-BLK', price: 449, stock: 30, sold: 0, rating: 0, reviews: 0, weightKg: 2, dims: [35, 25, 12], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'DRAFT', daysAgo: 1, images: ['/images/interest_home_living.jpg'], description: 'One hundred natural and painted wooden blocks with water-based paint, in a storage tub. For ages 2 and up.', highlights: ['100 pieces', 'Water-based paint'], specs: [] },
  // Suspended vendor: published, but hidden from customers while the vendor is suspended.
  { vendor: 'tanner-and-oak', slug: 'full-grain-market-tote', name: 'Full-Grain Market Tote', category: 'bags', brand: 'Tanner & Oak', sku: 'TO-TOT-FGM', barcode: '6009801234707', price: 2599, stock: 14, sold: 330, rating: 4.7, reviews: 48, weightKg: 0.9, dims: [42, 36, 6], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 50, images: ['/images/prod_tote.jpg'], description: 'A full-grain leather market tote, hand stitched in Maboneng, with an inside zip pocket and brass hardware.', highlights: ['Full-grain leather', 'Hand stitched'], specs: [['Size', '42 × 36 cm']] },
  { vendor: 'tanner-and-oak', slug: 'cashmere-blend-scarf', name: 'Cashmere Blend Scarf', category: 'scarves', brand: 'Tanner & Oak', sku: 'TO-SCF-CSH', barcode: '6009801234714', price: 1099, discountPrice: 899, stock: 33, sold: 95, rating: 4.5, reviews: 29, weightKg: 0.3, dims: [25, 20, 4], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 35, images: ['/images/interest_fashion.jpg'], description: 'A soft cashmere and merino blend scarf in a generous 190 cm length with fringed ends.', highlights: ['Cashmere and merino', '190 × 35 cm'], specs: [['Material', '30% cashmere, 70% merino']] },
  { vendor: 'tanner-and-oak', slug: 'leather-bifold-wallet', name: 'Leather Bifold Wallet', category: 'wallets', brand: 'Tanner & Oak', sku: 'TO-WAL-BIF', price: 699, stock: 40, sold: 180, rating: 4.6, reviews: 33, weightKg: 0.2, dims: [12, 10, 2], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 28, images: ['/images/prod_tote.jpg'], description: 'A slim full-grain leather bifold wallet with six card slots and a note compartment.', highlights: ['Six card slots', 'Full-grain leather'], specs: [] },
  // Karoo Craft Co. (approved, not VAT registered, ships itself)
  { vendor: 'karoo-craft-co', slug: 'cast-iron-potjie-pot-no3', name: 'Cast Iron Potjie Pot No. 3', category: 'braai', brand: 'Karoo Craft', sku: 'KCC-POT-NO3', price: 899, stock: 12, sold: 75, rating: 4.8, reviews: 21, weightKg: 7.5, dims: [35, 35, 30], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 40, images: ['/images/interest_kitchen.jpg'], description: 'A three-legged cast iron potjie pot (7.7 litres), pre-seasoned and ready for the fire.', highlights: ['7.7 litres', 'Pre-seasoned'], specs: [['Capacity', '7.7 L']] },
  { vendor: 'karoo-craft-co', slug: 'rooibos-linen-tea-towels-3', name: 'Rooibos Linen Tea Towels (Set of 3)', category: 'textiles', brand: 'Karoo Craft', sku: 'KCC-TWL-RB3', price: 289, stock: 40, sold: 130, rating: 4.6, reviews: 18, weightKg: 0.4, dims: [25, 20, 3], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 22, images: ['/images/deal_linen_throw.jpg'], description: 'Three stonewashed linen tea towels in rooibos red, sand and charcoal.', highlights: ['Pure linen', 'Set of three'], specs: [['Size', '50 × 70 cm']] },
  { vendor: 'karoo-craft-co', slug: 'hardwood-garden-trowel', name: 'Hardwood Garden Trowel', category: 'hand-tools', brand: 'Karoo Craft', sku: 'KCC-TRW-HWD', price: 199, stock: 3, sold: 44, rating: 4.5, reviews: 9, weightKg: 0.5, dims: [32, 9, 5], sizeBand: 'SMALL', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 12, images: ['/images/hero_marketplace.jpg'], description: 'A forged steel trowel with a sanded hardwood handle. Only a few left, handy for testing low stock.', highlights: ['Forged steel', 'Hardwood handle'], specs: [] },
  // Coastal Office Supply (approved, VAT registered, Martify warehouse stock)
  { vendor: 'coastal-office-supply', slug: 'a4-copy-paper-box-5-reams', name: 'A4 Copy Paper (Box of 5 Reams)', category: 'office-supplies', brand: 'Coastal', sku: 'COS-PAP-A45', price: 449, stock: 0, warehouseStock: 30, kznStock: 50, sold: 520, rating: 4.7, reviews: 61, weightKg: 12.5, dims: [43, 30, 22], sizeBand: 'MEDIUM', fulfilment: 'WAREHOUSE', status: 'PUBLISHED', daysAgo: 30, images: ['/images/hero_marketplace.jpg'], description: 'Five reams of 80 g/m² white A4 copy paper, 2 500 sheets in all.', highlights: ['80 g/m²', '2 500 sheets'], specs: [['Sheets', '2 500']] },
  { vendor: 'coastal-office-supply', slug: 'packing-tape-6-rolls', name: 'Clear Packing Tape (6 Rolls)', category: 'boxes', brand: 'Coastal', sku: 'COS-TAP-6RL', price: 159, stock: 0, warehouseStock: 2, kznStock: 0, sold: 300, rating: 4.4, reviews: 25, weightKg: 1.2, dims: [20, 15, 10], sizeBand: 'SMALL', fulfilment: 'WAREHOUSE', status: 'PUBLISHED', daysAgo: 18, images: ['/images/hero_marketplace.jpg'], description: 'Six rolls of 48 mm × 66 m clear packing tape. Only two in stock, handy for testing overselling.', highlights: ['48 mm × 66 m', 'Six rolls'], specs: [] },
  { vendor: 'coastal-office-supply', slug: 'mop-and-bucket-set', name: 'Spin Mop and Bucket Set', category: 'cleaning-kits', brand: 'Coastal', sku: 'COS-MOP-SPN', price: 549, discountPrice: 479, stock: 15, sold: 90, rating: 4.3, reviews: 14, weightKg: 3.8, dims: [50, 30, 30], sizeBand: 'MEDIUM', fulfilment: 'VENDOR', status: 'PUBLISHED', daysAgo: 9, images: ['/images/interest_home_living.jpg'], description: 'A spin mop with two microfibre heads and a 10-litre bucket with a foot pedal.', highlights: ['Two mop heads', '10 L bucket'], specs: [] },
];

/** Basic Retail Point records (test locations only). */
export const RETAIL_POINTS = [
  { code: 'RP-GP-0001', name: 'Rosebank Corner Store (test location)', province: 'GP', city: 'Johannesburg', suburb: 'Rosebank', address: '[test location] 1 Tyrwhitt Avenue', postalCode: '2196', phone: '+27110000001', openingHours: 'Mon to Fri 08:00 to 18:00, Sat 08:00 to 13:00', latitude: -26.1457, longitude: 28.0436 },
  { code: 'RP-GP-0002', name: 'Midrand Spaza and Parcel Point (test location)', province: 'GP', city: 'Midrand', suburb: 'Halfway House', address: '[test location] 5 New Road', postalCode: '1685', phone: '+27110000002', openingHours: 'Mon to Sat 07:00 to 19:00', latitude: -25.9992, longitude: 28.1263 },
  { code: 'RP-KZN-0001', name: 'Umhlanga Pharmacy Counter (test location)', province: 'KZN', city: 'Durban', suburb: 'Umhlanga', address: '[test location] 10 Lighthouse Road', postalCode: '4319', phone: '+27310000001', openingHours: 'Mon to Fri 08:30 to 17:30', latitude: -29.7262, longitude: 31.0849 },
  { code: 'RP-WC-0001', name: 'Observatory Book Exchange (test location)', province: 'WC', city: 'Cape Town', suburb: 'Observatory', address: '[test location] 80 Lower Main Road', postalCode: '7925', phone: '+27210000001', openingHours: 'Mon to Sat 09:00 to 17:00', latitude: -33.9386, longitude: 18.4715 },
  { code: 'RP-FS-0001', name: 'Bloemfontein Central Kiosk (test location, closed)', province: 'FS', city: 'Bloemfontein', suburb: 'Westdene', address: '[test location] 2 Zastron Street', postalCode: '9301', phone: '+27510000001', openingHours: 'Closed for testing', latitude: null, longitude: null, active: false },
];

/** Extra delivery addresses for the test customer (the first, Home, is created with the account). */
export const CUSTOMER_ADDRESSES = [
  { label: 'Work', recipient: 'Claire Bennett', phone: '+27820000011', line1: '[test] 140 West Street', line2: 'Floor 3', suburb: 'Sandton', city: 'Johannesburg', province: 'Gauteng', postalCode: '2196' },
  { label: 'Parents', recipient: 'Margaret Bennett', phone: '+27820000099', line1: '[test] 7 Marine Parade', suburb: 'North Beach', city: 'Durban', province: 'KwaZulu-Natal', postalCode: '4001' },
];

/** Sample coupons. Dates are relative to the day the seed runs. */
export const COUPONS = [
  { code: 'WELCOME10', description: '10% off your first order (Martify pays)', type: 'PERCENTAGE' as const, value: 10, maxDiscount: 200, minSpend: 300, perCustomerLimit: 1, usageLimit: 1000, fundedBy: 'MARTIFY' as const, startDays: -1, endDays: 365 },
  { code: 'SAVE50', description: 'R50 off orders over R500', type: 'FIXED' as const, value: 50, minSpend: 500, perCustomerLimit: 3, usageLimit: 100, fundedBy: 'MARTIFY' as const, startDays: -1, endDays: 90 },
  { code: 'UBUNTU15', description: '15% off Ubuntu Home & Tech items (vendor pays)', type: 'PERCENTAGE' as const, value: 15, maxDiscount: 500, minSpend: 0, perCustomerLimit: 2, usageLimit: null, fundedBy: 'VENDOR' as const, vendor: 'ubuntu-home-and-tech', startDays: -1, endDays: 60 },
  { code: 'KAROO20', description: '20% off Karoo Craft Co. items (cost shared 50/50)', type: 'PERCENTAGE' as const, value: 20, maxDiscount: 300, minSpend: 200, perCustomerLimit: 1, usageLimit: 50, fundedBy: 'SHARED' as const, vendorSharePct: 50, vendor: 'karoo-craft-co', startDays: -1, endDays: 60 },
  { code: 'EXPIRED5', description: 'Expired coupon for testing', type: 'FIXED' as const, value: 5, minSpend: 0, perCustomerLimit: null, usageLimit: null, fundedBy: 'MARTIFY' as const, startDays: -30, endDays: -1 },
];

/** Active promotions, one of each type. Hours are relative to the time the seed runs. */
export const PROMOTIONS = [
  { type: 'TODAYS_DEAL' as const, title: "Today's Deals: cosy throws", fundedBy: 'MARTIFY' as const, startHours: -1, endHours: 24 * 14, items: [{ product: 'waffle-organic-cotton-throw', promoPrice: 749 }] },
  { type: 'ONE_DAY_ONLY' as const, title: 'One Day Only: braai tools', fundedBy: 'MARTIFY' as const, startHours: -1, endHours: 23, items: [{ product: 'stainless-steel-braai-tool-set', promoPrice: 449, stockLimit: 20 }] },
  { type: 'SPECIAL_OFFER' as const, title: 'Special Offer: potjie season', vendor: 'karoo-craft-co', startHours: -1, endHours: 24 * 30, items: [{ product: 'cast-iron-potjie-pot-no3', promoPrice: 799 }] },
];
