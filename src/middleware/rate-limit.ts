import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { env, isTest, onVercel } from '../config/env';
import { PgRateLimitStore } from './rate-limit-store';

const message = (text: string) => ({ error: { code: 'rate_limited', message: text } });

/**
 * Limits are plain numbers in production. In the automated tests they are very high, except when a test sets
 * RATE_LIMIT_TEST=low: then every limiter allows only 3 requests, so the tests can prove the limits really block.
 */
const limitOf = (production: number) => () => (isTest ? (process.env.RATE_LIMIT_TEST === 'low' ? 3 : 10_000) : production);

const who = (req: Request) => (req.user?.id ? `u:${req.user.id}` : `ip:${ipKeyGenerator(req.ip ?? '0.0.0.0')}`);
const whoAndEmail = (req: Request) => `${who(req)}|${String(req.body?.email ?? '').toLowerCase().slice(0, 120)}`;

/** Shared counters (PostgreSQL) on Vercel or when RATE_LIMIT_STORE=postgres; in-memory counters otherwise. */
const sharedStore = (env.RATE_LIMIT_STORE ?? (onVercel ? 'postgres' : 'memory')) === 'postgres';

export function makeLimiter(opts: { windowMs: number; limit: number; text: string; key?: (req: Request) => string }) {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: limitOf(opts.limit),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: opts.key ?? ((req) => who(req)),
    message: message(opts.text),
    ...(sharedStore ? { store: new PgRateLimitStore(opts.text) } : {}),
  });
}

/** General API limit per IP. */
export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: isTest ? 10_000 : 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: message('Too many requests. Please wait a minute and try again.'),
});

/** Registration and other public forms (brute-force and spam protection). */
export const authLimiter = makeLimiter({ windowMs: 15 * 60_000, limit: 30, text: 'Too many attempts. Please wait 15 minutes and try again.' });
/** Sign-in: per person and address, so one wrong password cannot lock out everybody behind the same network. */
export const loginLimiter = makeLimiter({ windowMs: 15 * 60_000, limit: 10, key: whoAndEmail, text: 'Too many sign-in attempts. Please wait 15 minutes and try again.' });
/** The six-digit code staff enter after their password. */
export const twoFactorLimiter = makeLimiter({ windowMs: 15 * 60_000, limit: 10, text: 'Too many wrong codes. Please wait 15 minutes and sign in again.' });
/** Sending and checking one-time codes (email or phone). */
export const otpLimiter = makeLimiter({ windowMs: 15 * 60_000, limit: 10, text: 'Too many code requests. Please wait 15 minutes and try again.' });
/** Asking for a password reset link and using it. */
export const passwordResetLimiter = makeLimiter({ windowMs: 60 * 60_000, limit: 5, key: whoAndEmail, text: 'Too many password reset attempts. Please wait an hour and try again.' });
/** Wallet top-ups. */
export const topUpLimiter = makeLimiter({ windowMs: 10 * 60_000, limit: 10, text: 'Too many top-up attempts. Please wait a few minutes and try again.' });
/** Retail Point collection-code checks (a parcel also locks itself after wrong codes). */
export const collectionCodeLimiter = makeLimiter({ windowMs: 10 * 60_000, limit: 40, text: 'Too many collection code checks. Please wait a few minutes and try again.' });

/** Checkout and payment retries per person. */
export const checkoutLimiter = makeLimiter({ windowMs: 10 * 60_000, limit: 20, text: 'Too many checkout attempts. Please wait a few minutes and try again.' });
/** Coupon checks per person (stops guessing coupon codes). */
export const couponLimiter = makeLimiter({ windowMs: 10 * 60_000, limit: 30, text: 'Too many coupon attempts. Please wait a few minutes and try again.' });
/** Public order tracking per IP (stops guessing order numbers and emails). */
export const trackingLimiter = makeLimiter({ windowMs: 15 * 60_000, limit: 20, text: 'Too many tracking attempts. Please wait 15 minutes and try again.' });
