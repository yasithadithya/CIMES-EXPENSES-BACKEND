import { prisma } from '../db';
import { isPermissionKey, type PermissionKey } from '../permissions/registry';

const TTL_MS = 60_000;

interface Entry {
  permissions: ReadonlySet<PermissionKey>;
  expiresAt: number;
}

// In-process cache. Assumes a single API instance (see PROGRESS.md assumptions).
const cache = new Map<string, Entry>();

/** Effective permissions = union of the user's active roles' permissions. */
export async function loadPermissions(userId: string): Promise<ReadonlySet<PermissionKey>> {
  const now = Date.now();
  const hit = cache.get(userId);
  if (hit && hit.expiresAt > now) return hit.permissions;

  const rows = await prisma.rolePermission.findMany({
    where: { role: { isActive: true, users: { some: { userId } } } },
    select: { permissionKey: true },
  });
  const permissions = new Set<PermissionKey>();
  for (const r of rows) if (isPermissionKey(r.permissionKey)) permissions.add(r.permissionKey);
  cache.set(userId, { permissions, expiresAt: now + TTL_MS });
  return permissions;
}

/** Call after any change to roles, role permissions or user-role assignments. */
export function invalidatePermissions(userId?: string): void {
  if (userId) cache.delete(userId);
  else cache.clear();
}
