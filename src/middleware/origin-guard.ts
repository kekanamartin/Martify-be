import type { RequestHandler } from 'express';
import { forbidden } from '../lib/errors';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request protection. Martify signs people in with a token that the website sends itself, not with a cookie,
 * so a hostile site cannot ride on someone's session. As a second layer, any request that changes data and comes from a
 * browser page on an address that is not on the allowed list is refused. Server-to-server calls (PayFast, Shipday) carry no
 * Origin header and are checked by their own signature or token.
 */
export function originGuard(allowed: string[]): RequestHandler {
  return (req, _res, next) => {
    if (SAFE.has(req.method)) return next();
    const origin = req.get('origin');
    if (!origin || allowed.includes(origin)) return next();
    // A request to the API from the API's own address is fine (the mock PayFast pages post to it).
    const host = req.get('host');
    try { if (host && new URL(origin).host === host) return next(); } catch { /* not a URL: refused below */ }
    return next(forbidden('This request came from a website we do not trust.'));
  };
}
