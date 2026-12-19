import { z } from 'zod';

export const password = z
  .string()
  .min(8, 'Use at least 8 characters.')
  .max(128)
  .regex(/[A-Za-z]/, 'Include at least one letter.')
  .regex(/\d/, 'Include at least one number.');

export const email = z.string().trim().toLowerCase().email('Enter a valid email address.').max(254);
export const saMobile = z
  .string()
  .trim()
  .refine((v) => /^(\+27|0)\d{9}$/.test(v.replace(/[\s()-]/g, '')), 'Enter a South African mobile number, e.g. 082 555 0192.');

export const registerSchema = z.object({
  firstName: z.string().trim().min(1, 'Required.').max(80),
  lastName: z.string().trim().min(1, 'Required.').max(80),
  email,
  mobile: saMobile.optional().or(z.literal('').transform(() => undefined)),
  password,
  acceptTerms: z.literal(true, { errorMap: () => ({ message: 'Please accept the Terms and Conditions.' }) }),
  marketingConsent: z.boolean().optional(),
});

export const loginSchema = z.object({ email, password: z.string().min(1, 'Required.').max(128) });
export const twoFactorSchema = z.object({ challengeToken: z.string().min(10), code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code.') });
export const otpSendSchema = z.object({ channel: z.enum(['email', 'mobile']) });
export const otpVerifySchema = z.object({ channel: z.enum(['email', 'mobile']), code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code.') });
export const forgotSchema = z.object({ email });
export const resetSchema = z.object({ email, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code.'), password });
export const changePasswordSchema = z.object({ current: z.string().min(1), next: password });
