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
