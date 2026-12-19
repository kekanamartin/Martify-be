import type { PermissionKey, RoleKey } from './rbac/permissions';

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        firstName: string;
        lastName: string;
        roles: RoleKey[];
        permissions: Set<PermissionKey>;
        sessionId: string;
      };
    }
  }
}
export {};
