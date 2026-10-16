import type { Prisma } from '@prisma/client';
import { invalidatePermissions } from '../../core/auth';
import { prisma, type Tx } from '../../core/db';
import { BusinessRuleError, NotFoundError, skipTake } from '../../core/http';
import { recordAudit, type AuditActor } from '../audit';
import { assertRbacInvariants, snapshotActorAdmin } from './guards';

const roleInclude = {
  permissions: { select: { permissionKey: true } },
  _count: { select: { users: { where: { user: { isActive: true } } } } },
} as const satisfies Prisma.RoleInclude;

type RoleRow = Prisma.RoleGetPayload<{ include: typeof roleInclude }>;

function toDto(r: RoleRow) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    isSystem: r.isSystem,
    isActive: r.isActive,
    userCount: r._count.users,
    permissionKeys: r.permissions.map((p) => p.permissionKey).sort(),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export async function list(q: { page: number; pageSize: number; search?: string; isActive?: boolean }) {
  const where: Prisma.RoleWhereInput = {
    ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
    ...(q.isActive === undefined ? {} : { isActive: q.isActive }),
  };
  const [rows, total] = await Promise.all([
    prisma.role.findMany({ where, include: roleInclude, orderBy: [{ isSystem: 'desc' }, { name: 'asc' }], ...skipTake(q.page, q.pageSize) }),
    prisma.role.count({ where }),
  ]);
  return { rows: rows.map(toDto), total };
}

async function getRow(db: Tx | typeof prisma, id: string): Promise<RoleRow> {
  const r = await db.role.findUnique({ where: { id }, include: roleInclude });
  if (!r) throw new NotFoundError('Role not found');
  return r;
}

export async function get(id: string) {
  return toDto(await getRow(prisma, id));
}

export async function create(input: { name: string; description?: string; permissionKeys: string[] }, actor: AuditActor) {
  const role = await prisma.$transaction(async (tx) => {
    const r = await tx.role.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        permissions: { create: input.permissionKeys.map((permissionKey) => ({ permissionKey })) },
      },
      include: roleInclude,
    });
    await recordAudit(tx, { ...actor, action: 'role.created', entityType: 'Role', entityId: r.id, after: toDto(r) });
    return r;
  });
  return toDto(role);
}

export async function update(id: string, input: { name?: string; description?: string | null }, actor: AuditActor) {
  const role = await prisma.$transaction(async (tx) => {
    const before = await getRow(tx, id);
    if (before.isSystem && input.name !== undefined && input.name !== before.name) {
      throw new BusinessRuleError('System roles cannot be renamed.');
    }
    const r = await tx.role.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
      include: roleInclude,
    });
    await recordAudit(tx, { ...actor, action: 'role.updated', entityType: 'Role', entityId: id, before: toDto(before), after: toDto(r) });
    return r;
  });
  return toDto(role);
}

export async function setPermissions(id: string, permissionKeys: string[], actor: AuditActor & { actorId: string }) {
  const role = await prisma.$transaction(async (tx) => {
    const before = await getRow(tx, id);
    const hadAdmin = await snapshotActorAdmin(tx, actor.actorId);
    await tx.rolePermission.deleteMany({ where: { roleId: id } });
    if (permissionKeys.length > 0) {
      await tx.rolePermission.createMany({ data: permissionKeys.map((permissionKey) => ({ roleId: id, permissionKey })) });
    }
    await tx.role.update({ where: { id }, data: { updatedAt: new Date() } });
    await assertRbacInvariants(tx, actor.actorId, hadAdmin);
    const after = await getRow(tx, id);
    await recordAudit(tx, {
      ...actor,
      action: 'role.permissions.updated',
      entityType: 'Role',
      entityId: id,
      before: { permissionKeys: toDto(before).permissionKeys },
      after: { permissionKeys: toDto(after).permissionKeys },
    });
    return after;
  });
  invalidatePermissions();
  return toDto(role);
}

export async function setActive(id: string, isActive: boolean, actor: AuditActor & { actorId: string }) {
  const role = await prisma.$transaction(async (tx) => {
    const before = await getRow(tx, id);
    if (before.isSystem && !isActive) throw new BusinessRuleError('System roles cannot be deactivated.');
    const hadAdmin = await snapshotActorAdmin(tx, actor.actorId);
    const r = await tx.role.update({ where: { id }, data: { isActive }, include: roleInclude });
    await assertRbacInvariants(tx, actor.actorId, hadAdmin);
    await recordAudit(tx, {
      ...actor,
      action: isActive ? 'role.activated' : 'role.deactivated',
      entityType: 'Role',
      entityId: id,
      before: { isActive: before.isActive },
      after: { isActive },
    });
    return r;
  });
  invalidatePermissions();
  return toDto(role);
}
