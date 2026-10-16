import type { Prisma } from '@prisma/client';
import { invalidatePermissions } from '../../core/auth';
import { prisma, type Tx } from '../../core/db';
import { BusinessRuleError, NotFoundError, ValidationError, skipTake } from '../../core/http';
import { recordAudit, type AuditActor } from '../audit';
import { SETUP_TOKEN_MINUTES, createPasswordToken, generateOpaqueToken, hashPassword, sendPasswordSetupEmail } from '../auth';
import { assertRbacInvariants, snapshotActorAdmin } from '../roles';

const userSelect = {
  id: true,
  username: true,
  email: true,
  fullName: true,
  phone: true,
  isActive: true,
  mustChangePassword: true,
  lockedUntil: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  roles: { select: { role: { select: { id: true, name: true, isActive: true } } } },
} as const satisfies Prisma.UserSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof userSelect }>;

function toDto(u: UserRow) {
  return { ...u, roles: u.roles.map((r) => r.role).sort((a, b) => a.name.localeCompare(b.name)) };
}

type Actor = AuditActor & { actorId: string };

export async function list(q: {
  page: number;
  pageSize: number;
  search?: string;
  roleId?: string;
  isActive?: boolean;
  sort: { field: 'fullName' | 'username' | 'createdAt' | 'lastLoginAt'; dir: 'asc' | 'desc' };
}) {
  const where: Prisma.UserWhereInput = {
    ...(q.search
      ? {
          OR: [
            { fullName: { contains: q.search, mode: 'insensitive' } },
            { username: { contains: q.search, mode: 'insensitive' } },
            { email: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : {}),
    ...(q.roleId ? { roles: { some: { roleId: q.roleId } } } : {}),
    ...(q.isActive === undefined ? {} : { isActive: q.isActive }),
  };
  const [rows, total] = await Promise.all([
    prisma.user.findMany({ where, select: userSelect, orderBy: { [q.sort.field]: q.sort.dir }, ...skipTake(q.page, q.pageSize) }),
    prisma.user.count({ where }),
  ]);
  return { rows: rows.map(toDto), total };
}

export async function options(search?: string) {
  return prisma.user.findMany({
    where: {
      isActive: true,
      ...(search ? { OR: [{ fullName: { contains: search, mode: 'insensitive' } }, { username: { contains: search, mode: 'insensitive' } }] } : {}),
    },
    select: { id: true, fullName: true, username: true },
    orderBy: { fullName: 'asc' },
    take: 50,
  });
}

async function getRow(db: Tx | typeof prisma, id: string): Promise<UserRow> {
  const u = await db.user.findUnique({ where: { id }, select: userSelect });
  if (!u) throw new NotFoundError('User not found');
  return u;
}

export async function get(id: string) {
  return toDto(await getRow(prisma, id));
}

async function assertRolesExist(tx: Tx, roleIds: string[]): Promise<void> {
  if (roleIds.length === 0) return;
  const found = await tx.role.count({ where: { id: { in: roleIds }, isActive: true } });
  if (found !== new Set(roleIds).size) {
    throw new ValidationError('One or more roles do not exist or are inactive', {
      body: { formErrors: [], fieldErrors: { roleIds: ['One or more roles do not exist or are inactive'] } },
    });
  }
}

export async function create(
  input: {
    username: string;
    email: string;
    fullName: string;
    phone?: string;
    roleIds: string[];
    passwordMode: 'TEMP_PASSWORD' | 'EMAIL_LINK';
    temporaryPassword?: string;
  },
  actor: Actor,
) {
  // EMAIL_LINK users get an unusable random password until they set one.
  const passwordHash = await hashPassword(input.temporaryPassword ?? generateOpaqueToken());
  const roleIds = [...new Set(input.roleIds)];
  const { user, token } = await prisma.$transaction(async (tx) => {
    await assertRolesExist(tx, roleIds);
    const created = await tx.user.create({
      data: {
        username: input.username,
        email: input.email,
        fullName: input.fullName,
        phone: input.phone ?? null,
        passwordHash,
        mustChangePassword: input.passwordMode === 'TEMP_PASSWORD',
        roles: { create: roleIds.map((roleId) => ({ roleId })) },
      },
      select: userSelect,
    });
    const t = input.passwordMode === 'EMAIL_LINK' ? await createPasswordToken(tx, created.id, SETUP_TOKEN_MINUTES) : null;
    await recordAudit(tx, {
      ...actor,
      action: 'user.created',
      entityType: 'User',
      entityId: created.id,
      after: { ...toDto(created), passwordMode: input.passwordMode },
    });
    return { user: created, token: t };
  });
  if (token) void sendPasswordSetupEmail(user, token);
  return toDto(user);
}

export async function update(id: string, input: { email?: string; fullName?: string; phone?: string | null }, actor: Actor) {
  const user = await prisma.$transaction(async (tx) => {
    const before = await getRow(tx, id);
    const u = await tx.user.update({ where: { id }, data: input, select: userSelect });
    await recordAudit(tx, { ...actor, action: 'user.updated', entityType: 'User', entityId: id, before: toDto(before), after: toDto(u) });
    return u;
  });
  return toDto(user);
}

export async function setActive(id: string, isActive: boolean, actor: Actor) {
  if (!isActive && id === actor.actorId) throw new BusinessRuleError('You cannot deactivate your own account.');
  const user = await prisma.$transaction(async (tx) => {
    const before = await getRow(tx, id);
    const hadAdmin = await snapshotActorAdmin(tx, actor.actorId);
    const u = await tx.user.update({
      where: { id },
      data: isActive ? { isActive: true } : { isActive: false, tokenVersion: { increment: 1 } },
      select: userSelect,
    });
    if (!isActive) {
      await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await assertRbacInvariants(tx, actor.actorId, hadAdmin);
    await recordAudit(tx, {
      ...actor,
      action: isActive ? 'user.activated' : 'user.deactivated',
      entityType: 'User',
      entityId: id,
      before: { isActive: before.isActive },
      after: { isActive },
    });
    return u;
  });
  invalidatePermissions(id);
  return toDto(user);
}

export async function setRoles(id: string, roleIds: string[], actor: Actor) {
  const unique = [...new Set(roleIds)];
  const user = await prisma.$transaction(async (tx) => {
    const before = await getRow(tx, id);
    await assertRolesExist(tx, unique);
    const hadAdmin = await snapshotActorAdmin(tx, actor.actorId);
    await tx.userRole.deleteMany({ where: { userId: id } });
    if (unique.length > 0) await tx.userRole.createMany({ data: unique.map((roleId) => ({ userId: id, roleId })) });
    await tx.user.update({ where: { id }, data: { updatedAt: new Date() } });
    await assertRbacInvariants(tx, actor.actorId, hadAdmin);
    const after = await getRow(tx, id);
    await recordAudit(tx, {
      ...actor,
      action: 'user.roles.updated',
      entityType: 'User',
      entityId: id,
      before: { roles: toDto(before).roles.map((r) => r.name) },
      after: { roles: toDto(after).roles.map((r) => r.name) },
    });
    return after;
  });
  invalidatePermissions(id);
  return toDto(user);
}

/** Admin password reset: revokes all sessions; either sets a temporary password or emails a link. */
export async function adminResetPassword(
  id: string,
  input: { mode: 'TEMP_PASSWORD' | 'EMAIL_LINK'; temporaryPassword?: string },
  actor: Actor,
) {
  const passwordHash = input.temporaryPassword ? await hashPassword(input.temporaryPassword) : null;
  const { user, token } = await prisma.$transaction(async (tx) => {
    await getRow(tx, id);
    const u = await tx.user.update({
      where: { id },
      data: {
        tokenVersion: { increment: 1 },
        failedLoginCount: 0,
        lockedUntil: null,
        ...(passwordHash ? { passwordHash, mustChangePassword: true } : {}),
      },
      select: userSelect,
    });
    await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    const t = input.mode === 'EMAIL_LINK' ? await createPasswordToken(tx, id, SETUP_TOKEN_MINUTES) : null;
    await recordAudit(tx, { ...actor, action: 'user.password.admin_reset', entityType: 'User', entityId: id, after: { mode: input.mode } });
    return { user: u, token: t };
  });
  if (token) void sendPasswordSetupEmail(user, token);
  return toDto(user);
}
