import type { OtpPurpose, User } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { hashCode, randomCode, safeEqual } from '../lib/crypto';
import { unprocessable } from '../lib/errors';
import { email, templates } from './email';
import { sms } from './sms';

const TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;

const purposeLabel: Record<OtpPurpose, string> = {
  EMAIL_VERIFY: 'email verification',
  MOBILE_VERIFY: 'mobile verification',
  PASSWORD_RESET: 'password reset',
  LOGIN_2FA: 'sign-in',
};

/**
 * Creates a one-time code and sends it. Mobile codes go by SMS; while the SMS driver
 * is the mock (no SMS account yet) the same code is also emailed, as the build plan says.
 * Returns the code only so tests can use it; callers never send it to the browser.
 */
export async function issueOtp(user: Pick<User, 'id' | 'email' | 'mobile' | 'firstName'>, purpose: OtpPurpose, channel: 'email' | 'mobile' = 'email') {
  await prisma.otpCode.updateMany({ where: { userId: user.id, purpose, consumedAt: null }, data: { consumedAt: new Date() } });
  const code = randomCode();
  const otp = await prisma.otpCode.create({
    data: { userId: user.id, purpose, channel, codeHash: hashCode(code), expiresAt: new Date(Date.now() + TTL_MS) },
  });
  const t = templates.otp(user.firstName, code, purposeLabel[purpose]);
  if (channel === 'mobile' && user.mobile) {
    await sms.send(user.mobile, `Martify: your ${purposeLabel[purpose]} code is ${code}. It expires in 10 minutes.`);
    if (!sms.delivers) await email.send({ to: user.email, ...t, text: `${t.text}\n\n(This code was sent by email because SMS is not available yet.)` });
  } else {
    await email.send({ to: user.email, ...t });
  }
  return { id: otp.id, code };
}

/** Checks a code. Wrong codes count against a limit of five attempts. */
export async function consumeOtp(userId: string, purpose: OtpPurpose, code: string, otpId?: string) {
  const otp = await prisma.otpCode.findFirst({
    where: { userId, purpose, consumedAt: null, ...(otpId ? { id: otpId } : {}) },
    orderBy: { createdAt: 'desc' },
  });
  const invalid = unprocessable('That code is incorrect or has expired. Ask for a new code.');
  if (!otp || otp.expiresAt < new Date() || otp.attempts >= MAX_ATTEMPTS) throw invalid;
  if (!safeEqual(otp.codeHash, hashCode(code.trim()))) {
    await prisma.otpCode.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
    throw invalid;
  }
  await prisma.otpCode.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
  return otp;
}
