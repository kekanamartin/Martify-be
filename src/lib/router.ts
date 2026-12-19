import { Router, type RequestHandler } from 'express';
import { forbidden, unauthorized } from './errors';
import type { PermissionKey } from '../rbac/permissions';

/**
 * Every endpoint must declare who may call it. There is no way to register a route
 * without an access policy, and the registry lets the tests check every route.
 *
 *  - 'public'          anyone
 *  - 'authenticated'   any signed-in user (only for own-session endpoints such as /auth/me)
 *  - { any: [...] }    signed-in user holding at least one of these permissions
 */
export type Access = 'public' | 'authenticated' | { any: PermissionKey[] };

export interface RouteRecord {
  method: string;
  path: string;
  access: Access;
}

export const routeRegistry: RouteRecord[] = [];

export const perm = (...keys: PermissionKey[]): Access => ({ any: keys });

export function guard(access: Access): RequestHandler {
  return (req, _res, next) => {
    if (access === 'public') return next();
    if (!req.user) return next(unauthorized());
    if (access === 'authenticated') return next();
    if (access.any.some((p) => req.user!.permissions.has(p))) return next();
    return next(forbidden());
  };
}

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Router whose verbs take an access policy before the handlers. */
export function secureRouter(prefix: string) {
  const router = Router();
  const add =
    (method: Method) =>
    (path: string, access: Access, ...handlers: RequestHandler[]) => {
      routeRegistry.push({ method: method.toUpperCase(), path: `${prefix}${path}`, access });
      router[method](path, guard(access), ...handlers);
    };
  return { router, prefix, get: add('get'), post: add('post'), put: add('put'), patch: add('patch'), delete: add('delete') };
}
