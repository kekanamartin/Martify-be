import bcrypt from 'bcryptjs';
import type { Request } from 'express';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { conflict, forbidden, unauthorized, unprocessable } from '../../lib/errors';
import { signToken, ttlMs, verifyToken } from '../../services/tokens';
import { consumeOtp, issueOtp } from '../../services/otp';
import { STAFF_ROLES, type RoleKey } from '../../rbac/permissions';
import { userView } from './user-view';

export const hashPassword = (p: string) => bcrypt.hash(p, 12);

let dummy: Promise<string> | null = null;
/** Hash used when the email does not exist, so both paths take the same time. */
const dummyHash = () => (dummy ??= bcrypt.hash('not-a-real-password', 12));

export async function createSession(userId: string, req?: Request) {
  const session = await prisma.userSession.create({
    data: {
      userId,
      userAgent: req?.get('user-agent')?.slice(0, 300),
      ip: req?.ip,
      expiresAt: new Date(Date.now() + ttlMs(env.JWT_TTL)),
    },
  });
  await prisma.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
  return { token: signToken({ sub: userId, sid: session.id, typ: 'access' }), expiresAt: session.expiresAt };
}

export async function assignRole(userId: string, key: RoleKey, tx = prisma) {
  const role = await tx.role.findUniqueOrThrow({ where: { key } });
  await tx.userRole.upsert({ where: { userId_roleId: { userId, roleId: role.id } }, update: {}, create: { userId, roleId: role.id } });
}

export function normaliseMobile(m?: string | null) {
  if (!m) return null;
  const digits = m.replace(/[\s()-]/g, '');
  return digits.startsWith('0') ? `+27${digits.slice(1)}` : digits;
}

export async function registerCustomer(input: {
  firstName: string;
  lastName: string;
  email: string;
  mobile?: string;
  password: string;
  marketingConsent?: boolean;
}) {
  const email = input.email.toLowerCase();
  const mobile = normaliseMobile(input.mobile);
  if (await prisma.user.findUnique({ where: { email } })) throw conflict('An account with this email already exists. Sign in instead.');
  if (mobile && (await prisma.user.findUnique({ where: { mobile } }))) throw conflict('This mobile number is already linked to an account.');
  const user = await prisma.$transaction(async (tx) => {
    const u = await tx.user.create({
      data: {
        email,
        mobile,
        firstName: input.firstName.trim(),
        lastName: input.lastName.trim(),
        passwordHash: await hashPassword(input.password),
        termsAcceptedAt: new Date(),
        marketingConsent: Boolean(input.marketingConsent),
      },
    });
    await tx.customer.create({ data: { userId: u.id } });
    await assignRole(u.id, 'CUSTOMER', tx as typeof prisma);
    if (input.marketingConsent) {
      await tx.newsletterSubscriber.upsert({
        where: { email },
        update: { marketingConsent: true, consentAt: new Date(), unsubscribedAt: null },
        create: { email, marketingConsent: true, consentAt: new Date(), source: 'registration' },
      });
    }
    return u;
  });
  await issueOtp(user, 'EMAIL_VERIFY', 'email');
  return user;
}

/** Roles that must use a second factor at every sign-in. */
async function needsTwoFactor(userId: string, optedIn: boolean) {
  if (optedIn) return true;
  const roles = await prisma.userRole.findMany({ where: { userId }, include: { role: true } });
  return roles.some((r) => r.role.isStaff || STAFF_ROLES.includes(r.role.key as RoleKey));
}

export async function login(emailIn: string, password: string, req: Request) {
  const user = await prisma.user.findUnique({ where: { email: emailIn.toLowerCase() } });
  // Same message and similar timing whether or not the email exists.
  const ok = await bcrypt.compare(password, user?.passwordHash ?? (await dummyHash()));
  if (!user || !ok) throw unauthorized('Incorrect email or password.');
  if (user.status !== 'ACTIVE') throw forbidden('This account is suspended. Contact support@martify.co.za.');
  if (await needsTwoFactor(user.id, user.twoFactorEnabled)) {
    const otp = await issueOtp(user, 'LOGIN_2FA', 'email');
    const challengeToken = signToken({ sub: user.id, sid: otp.id, typ: '2fa' }, '10m');
    return { twoFactorRequired: true as const, challengeToken, sentTo: maskEmail(user.email) };
  }
  const session = await createSession(user.id, req);
  return { twoFactorRequired: false as const, ...session, user: await userView(user.id) };
}

export async function completeTwoFactor(challengeToken: string, code: string, req: Request) {
  const claims = verifyToken(challengeToken);
  if (!claims || claims.typ !== '2fa') throw unauthorized('Your sign-in attempt expired. Please sign in again.');
  await consumeOtp(claims.sub, 'LOGIN_2FA', code, claims.sid);
  const session = await createSession(claims.sub, req);
  return { ...session, user: await userView(claims.sub) };
}

export async function requestPasswordReset(emailIn: string) {
  const user = await prisma.user.findUnique({ where: { email: emailIn.toLowerCase() } });
  // Always answer the same way so the form does not reveal which emails have accounts.
  if (user && user.status === 'ACTIVE') await issueOtp(user, 'PASSWORD_RESET', 'email');
}

export async function resetPassword(emailIn: string, code: string, password: string) {
  const user = await prisma.user.findUnique({ where: { email: emailIn.toLowerCase() } });
  if (!user) throw unprocessable('That code is incorrect or has expired. Ask for a new code.');
  await consumeOtp(user.id, 'PASSWORD_RESET', code);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(password), mustChangePassword: false, emailVerifiedAt: user.emailVerifiedAt ?? new Date() } }),
    // Signing in elsewhere stops working after a reset.
    prisma.userSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
}

export async function changePassword(userId: string, current: string, next: string, keepSessionId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!(await bcrypt.compare(current, user.passwordHash))) throw unprocessable('Your current password is not correct.', { fields: { current: 'Not correct.' } });
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(next), mustChangePassword: false } }),
    prisma.userSession.updateMany({ where: { userId, revokedAt: null, id: { not: keepSessionId } }, data: { revokedAt: new Date() } }),
  ]);
}

export function maskEmail(e: string) {
  const [name, domain] = e.split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${domain}`;
}
