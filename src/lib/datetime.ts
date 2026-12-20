import { z } from 'zod';

/** South Africa is UTC+2 all year (no daylight saving). */
export const SAST_OFFSET_MINUTES = 120;
export const SA_TIME_ZONE = 'Africa/Johannesburg';

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;

/**
 * Parses a date and time from a form. A value with no zone ("2026-12-19T12:00" or "2026-12-19") means South African time.
 * A value with Z or an offset keeps it. Returns null when it is not a valid date.
 */
export function parseSaDateTime(input: unknown): Date | null {
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
  if (typeof input !== 'string') return null;
  const v = input.trim();
  const m = LOCAL.exec(v);
  if (m) {
    const [, y, mo, d, h = '0', mi = '0', s = '0'] = m;
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - SAST_OFFSET_MINUTES * 60_000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(v)) return null;
  const date = new Date(v);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** zod type for a date and time typed in a form (South African time unless a zone is given). */
export const saDateTime = z.preprocess(
  (v) => parseSaDateTime(v) ?? v,
  z.date({ errorMap: () => ({ message: 'Enter a valid date and time.' }) }),
);

/** "2026-12-19T14:30" in South African time (the format of a datetime-local input). */
export function toSaLocalInput(d: Date): string {
  return new Date(d.getTime() + SAST_OFFSET_MINUTES * 60_000).toISOString().slice(0, 16);
}

/** "19 Dec 2026, 14:30" in South African time (for emails and notifications). */
export function formatSaDateTime(d: Date): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: SA_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(/,?\s/, ' ').replace(/(\d{4}) /, '$1, ');
}
