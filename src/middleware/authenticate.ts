import type { RequestHandler } from 'express';
import { prisma } from '../lib/prisma';
import { verifyToken } from '../services/tokens';
import type { PermissionKey, RoleKey } from '../rbac/permissions';

/**
 * Reads the Bearer token (if any), checks the session is live and loads the user's
 * roles and permissions from the database. Never rejects: route policies decide.
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  try {
    const header = req.get('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return next();
    const claims = verifyToken(token);
    if (!claims || claims.typ !== 'access') return next();
    const session = await prisma.userSession.findUnique({
      where: { id: claims.sid },
      include: { user: { include: { roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } } } } },
    });
    if (!session || session.revokedAt || session.expiresAt < new Date() || session.userId !== claims.sub) return next();
    const u = session.user;
    if (u.status !== 'ACTIVE') return next();
    const permissions = new Set<PermissionKey>();
    for (const ur of u.roles) for (const rp of ur.role.permissions) permissions.add(rp.permission.key as PermissionKey);
    req.user = {
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      roles: u.roles.map((r) => r.role.key as RoleKey),
      permissions,
      sessionId: session.id,
    };
    // Light-touch activity tracking (at most once a minute per session).
    if (Date.now() - session.lastSeenAt.getTime() > 60000) {
      prisma.userSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
    }
    return next();
  } catch (err) {
    return next(err);
  }
};
