import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env';

/**
 * Access tokens are signed JWTs that point at a row in user_sessions. Signing out
 * (or an admin suspending the account) revokes the session, so the token stops
 * working at once even though it has not expired.
 */
export interface TokenClaims {
  sub: string;
  sid: string;
  typ: 'access' | '2fa';
}

export const signToken = (claims: TokenClaims, expiresIn: string = env.JWT_TTL) =>
  jwt.sign(claims, env.JWT_SECRET, { expiresIn: expiresIn as SignOptions['expiresIn'], issuer: 'martify' });

export function verifyToken(token: string): TokenClaims | null {
  try {
    return jwt.verify(token, env.JWT_SECRET, { issuer: 'martify' }) as TokenClaims;
  } catch {
    return null;
  }
}

/** Parses "7d", "15m", "12h" into milliseconds. */
export function ttlMs(ttl: string): number {
  const m = /^(\d+)([smhd])$/.exec(ttl);
  if (!m) return 7 * 86400000;
  return Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2] as 's' | 'm' | 'h' | 'd'];
}
