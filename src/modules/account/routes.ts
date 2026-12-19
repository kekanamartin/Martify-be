import { z } from 'zod';
import { perm, secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { conflict, notFound } from '../../lib/errors';
import { normaliseMobile } from '../auth/service';
import { saMobile } from '../auth/schemas';
import { userView } from '../auth/user-view';
import { PROVINCES } from '../vendor/schemas';

/** Customer's own profile and delivery addresses. Orders, wallet and returns arrive in later modules. */
const r = secureRouter('/account');
const self = perm('account.self');

const profileSchema = z.object({
  firstName: z.string().trim().min(1, 'Required.').max(80),
  lastName: z.string().trim().min(1, 'Required.').max(80),
  mobile: saMobile.optional().or(z.literal('').transform(() => undefined)),
  marketingConsent: z.boolean().optional(),
});

r.put('/profile', self, validate(profileSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof profileSchema>;
  const me = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  const mobile = normaliseMobile(b.mobile);
  if (mobile && mobile !== me.mobile && (await prisma.user.findUnique({ where: { mobile } }))) throw conflict('This mobile number is already linked to another account.');
  await prisma.user.update({
    where: { id: me.id },
    data: {
      firstName: b.firstName,
      lastName: b.lastName,
      mobile,
      // A new number has to be verified again.
      mobileVerifiedAt: mobile === me.mobile ? me.mobileVerifiedAt : null,
      ...(b.marketingConsent != null ? { marketingConsent: b.marketingConsent } : {}),
    },
  });
  res.json({ user: await userView(me.id) });
}));

const addressSchema = z.object({
  label: z.string().trim().min(1).max(40),
  recipient: z.string().trim().min(2, 'Required.').max(120),
  phone: saMobile,
  line1: z.string().trim().min(3, 'Required.').max(160),
  line2: z.string().trim().max(160).optional(),
  suburb: z.string().trim().max(80).optional(),
  city: z.string().trim().min(2, 'Required.').max(80),
  province: z.enum(PROVINCES),
  postalCode: z.string().trim().regex(/^\d{4}$/, 'Use the 4-digit postal code.'),
  isDefault: z.boolean().default(false),
});

async function customerId(userId: string) {
  const c = await prisma.customer.upsert({ where: { userId }, update: {}, create: { userId } });
  return c.id;
}

r.get('/addresses', self, asyncHandler(async (req, res) => {
  const cid = await customerId(req.user!.id);
  res.json({ items: await prisma.customerAddress.findMany({ where: { customerId: cid }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }) });
}));

r.post('/addresses', self, validate(addressSchema), asyncHandler(async (req, res) => {
  const cid = await customerId(req.user!.id);
  const first = (await prisma.customerAddress.count({ where: { customerId: cid } })) === 0;
  const a = await prisma.$transaction(async (tx) => {
    if (req.body.isDefault || first) await tx.customerAddress.updateMany({ where: { customerId: cid }, data: { isDefault: false } });
    return tx.customerAddress.create({ data: { ...req.body, isDefault: req.body.isDefault || first, customerId: cid } });
  });
  res.status(201).json(a);
}));

r.put('/addresses/:id', self, validate(addressSchema), asyncHandler(async (req, res) => {
  const cid = await customerId(req.user!.id);
  const existing = await prisma.customerAddress.findFirst({ where: { id: String(req.params.id), customerId: cid } });
  if (!existing) throw notFound('Address');
  const a = await prisma.$transaction(async (tx) => {
    if (req.body.isDefault) await tx.customerAddress.updateMany({ where: { customerId: cid }, data: { isDefault: false } });
    return tx.customerAddress.update({ where: { id: existing.id }, data: req.body });
  });
  res.json(a);
}));

r.delete('/addresses/:id', self, asyncHandler(async (req, res) => {
  const cid = await customerId(req.user!.id);
  const { count } = await prisma.customerAddress.deleteMany({ where: { id: String(req.params.id), customerId: cid } });
  if (!count) throw notFound('Address');
  res.status(204).end();
}));

export default r;
