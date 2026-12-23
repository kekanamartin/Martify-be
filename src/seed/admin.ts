import bcrypt from 'bcryptjs';
import type { PrismaClient } from '@prisma/client';

/**
 * First administrator for a hosted site (staging or production), where the demo accounts are not loaded.
 * Reads SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD from the environment of the person running the seed (never from a file in the repository).
 * Creates one Super Admin if that email does not exist yet; an existing account is never changed. Staff sign in with a code sent by email.
 */
export async function seedFirstAdmin(prisma: PrismaClient, env: NodeJS.ProcessEnv = process.env) {
  const email = env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.SEED_ADMIN_PASSWORD;
  if (!email && !password) return { created: false as const, reason: 'not requested' };
  if (!email || !password) throw new Error('Set both SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (or neither).');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('SEED_ADMIN_EMAIL is not a valid email address.');
  if (password.length < 12 || /^(replace|change|password|example)/i.test(password)) throw new Error('SEED_ADMIN_PASSWORD must be at least 12 characters and not an example value.');
  if (await prisma.user.findUnique({ where: { email } })) return { created: false as const, reason: 'account already exists' };
  const role = await prisma.role.findUniqueOrThrow({ where: { key: 'SUPER_ADMIN' } });
  const user = await prisma.user.create({
    data: {
      email,
      firstName: env.SEED_ADMIN_FIRST_NAME?.trim() || 'Martify',
      lastName: env.SEED_ADMIN_LAST_NAME?.trim() || 'Admin',
      passwordHash: await bcrypt.hash(password, 12),
      emailVerifiedAt: new Date(),
      termsAcceptedAt: new Date(),
      twoFactorEnabled: true,
      // The person is asked to choose their own password at the first sign-in.
      mustChangePassword: true,
    },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  return { created: true as const, email };
}
