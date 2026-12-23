import crypto from 'node:crypto';
import { z } from 'zod';
import { secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { authLimiter } from '../../middleware/rate-limit';
import { prisma } from '../../lib/prisma';
import { getPublicSettings } from '../../services/settings';
import { email as mailer } from '../../services/email';
import { email } from '../auth/schemas';
import * as catalogue from '../catalogue/service';

const r = secureRouter('');

r.get('/health', 'public', asyncHandler(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ status: 'ok', time: new Date().toISOString() });
}));

/** Answers without touching the database: for uptime monitors (the full /health also checks the database). */
r.get('/health/live', 'public', (_req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

/** Customer-facing settings (free-delivery threshold, return windows, banners...). */
r.get('/settings/public', 'public', asyncHandler(async (_req, res) => {
  res.json(await getPublicSettings());
}));

/** Everything the home page needs in one call. */
r.get('/home', 'public', asyncHandler(async (_req, res) => {
  const [settings, categories, featured, newArrivals, bestSellers, vendors] = await Promise.all([
    getPublicSettings(),
    catalogue.listPublicCategories(),
    catalogue.searchProducts({ collection: 'featured', page: 1, pageSize: 8 }),
    catalogue.searchProducts({ sort: 'newest', page: 1, pageSize: 8 }),
    catalogue.searchProducts({ sort: 'best-selling', page: 1, pageSize: 8 }),
    catalogue.listPublicVendors(true),
  ]);
  const banners = ((settings['website.banners'] ?? []) as { active?: boolean }[]).filter((b) => b.active !== false);
  res.json({
    banners,
    homepage: settings['website.homepage'] ?? {},
    categories,
    featured: featured.items,
    newArrivals: newArrivals.items,
    bestSellers: bestSellers.items,
    deals: (await catalogue.searchProducts({ onSale: true, sort: 'best-selling', page: 1, pageSize: 8 })).items,
    vendors: vendors.slice(0, 6),
  });
}));

const newsletterSchema = z.object({
  email,
  marketingConsent: z.literal(true, { errorMap: () => ({ message: 'Please tick the box to agree to marketing emails.' }) }),
  source: z.string().max(40).optional(),
});

/** Newsletter sign-up. Stores explicit marketing consent with its time (POPIA). */
r.post('/newsletter', 'public', authLimiter, validate(newsletterSchema), asyncHandler(async (req, res) => {
  await prisma.newsletterSubscriber.upsert({
    where: { email: req.body.email },
    update: { marketingConsent: true, consentAt: new Date(), unsubscribedAt: null },
    create: { email: req.body.email, marketingConsent: true, consentAt: new Date(), source: req.body.source ?? 'footer' },
  });
  res.status(201).json({ subscribed: true });
}));

r.post('/newsletter/unsubscribe', 'public', authLimiter, validate(z.object({ email })), asyncHandler(async (req, res) => {
  await prisma.newsletterSubscriber.updateMany({ where: { email: req.body.email }, data: { marketingConsent: false, unsubscribedAt: new Date() } });
  res.json({ unsubscribed: true });
}));

const contactSchema = z.object({
  name: z.string().trim().min(1, 'Required.').max(120),
  email,
  topic: z.string().trim().max(80).optional(),
  orderId: z.string().trim().max(40).optional(),
  message: z.string().trim().min(10, 'Tell us a little more (10 characters or more).').max(5000),
});

r.post('/contact', 'public', authLimiter, validate(contactSchema), asyncHandler(async (req, res) => {
  const reference = `MSG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const msg = await prisma.contactMessage.create({ data: { ...req.body, reference } });
  await mailer.send({ to: req.body.email, subject: `We received your message (${reference})`, text: `Hi ${req.body.name},\n\nThanks for contacting Martify. Our team will reply within one business day.\n\nReference: ${reference}\n\nMartify Support` });
  res.status(201).json({ ticketId: msg.reference });
}));

export default r;
