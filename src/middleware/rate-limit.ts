import rateLimit from 'express-rate-limit';
import { isTest } from '../config/env';

const message = (text: string) => ({ error: { code: 'rate_limited', message: text } });

/** General API limit per IP. */
export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: isTest ? 10_000 : 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: message('Too many requests. Please wait a minute and try again.'),
});

/** Strict limit for sign-in, OTP and password reset (brute-force protection). */
export const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: isTest ? 10_000 : 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: message('Too many attempts. Please wait 15 minutes and try again.'),
});

/** Checkout and payment retries per IP. */
export const checkoutLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: isTest ? 10_000 : 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: message('Too many checkout attempts. Please wait a few minutes and try again.'),
});

/** Coupon checks per IP (stops guessing coupon codes). */
export const couponLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: isTest ? 10_000 : 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: message('Too many coupon attempts. Please wait a few minutes and try again.'),
});

/** Public order tracking per IP (stops guessing order numbers and emails). */
export const trackingLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: isTest ? 10_000 : 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: message('Too many tracking attempts. Please wait 15 minutes and try again.'),
});
