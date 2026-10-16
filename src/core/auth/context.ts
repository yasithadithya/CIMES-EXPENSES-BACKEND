import type { PermissionKey } from '../permissions/registry';

export interface AuthUser {
  id: string;
  username: string;
  email: string;
  fullName: string;
  mustChangePassword: boolean;
}

export interface AuthContext {
  user: AuthUser;
  permissions: ReadonlySet<PermissionKey>;
  ip?: string;
  userAgent?: string;
}

export function can(ctx: AuthContext, key: PermissionKey): boolean {
  return ctx.permissions.has(key);
}
