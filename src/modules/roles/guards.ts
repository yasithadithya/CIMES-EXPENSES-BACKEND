import type { Tx } from '../../core/db';
import { BusinessRuleError } from '../../core/http';

const ADMIN_KEY = 'admin.roles.manage';

async function userHasAdminKey(tx: Tx, userId: string): Promise<boolean> {
  const n = await tx.rolePermission.count({
    where: { permissionKey: ADMIN_KEY, role: { isActive: true, users: { some: { userId } } } },
  });
  return n > 0;
}

export async function snapshotActorAdmin(tx: Tx, actorId: string): Promise<boolean> {
  return userHasAdminKey(tx, actorId);
}

/**
 * Run INSIDE the transaction after an RBAC mutation; throws (rolling back) if:
 * - no active user holds admin.roles.manage any more, or
 * - the actor held admin.roles.manage before and has lost it.
 */
export async function assertRbacInvariants(tx: Tx, actorId: string, actorHadAdminBefore: boolean): Promise<void> {
  const remaining = await tx.user.count({
    where: {
      isActive: true,
      roles: { some: { role: { isActive: true, permissions: { some: { permissionKey: ADMIN_KEY } } } } },
    },
  });
  if (remaining === 0) {
    throw new BusinessRuleError('This change would leave no active user who can manage roles (admin.roles.manage).');
  }
  if (actorHadAdminBefore && !(await userHasAdminKey(tx, actorId))) {
    throw new BusinessRuleError('You cannot remove the admin.roles.manage permission from yourself.');
  }
}
