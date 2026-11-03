import type { Prisma } from '@prisma/client';
import { prisma } from '../../../core/db';
import { NotFoundError, skipTake } from '../../../core/http';
import { recordAudit, type AuditActor } from '../../audit';

export async function list(q: { page: number; pageSize: number; search?: string; isActive?: boolean }) {
  const where: Prisma.ProjectWhereInput = {
    ...(q.search
      ? {
          OR: [
            { code: { contains: q.search, mode: 'insensitive' } },
            { name: { contains: q.search, mode: 'insensitive' } },
            { client: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : {}),
    ...(q.isActive === undefined ? {} : { isActive: q.isActive }),
  };
  const [rows, total] = await Promise.all([
    prisma.project.findMany({
      where,
      orderBy: [{ isActive: 'desc' }, { code: 'asc' }],
      ...skipTake(q.page, q.pageSize),
    }),
    prisma.project.count({ where }),
  ]);
  return { rows, total };
}

export function create(input: { code: string; name: string; client?: string }, actor: AuditActor) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.project.create({
      data: { code: input.code, name: input.name, client: input.client || null },
    });
    await recordAudit(tx, {
      ...actor,
      action: 'project.created',
      entityType: 'Project',
      entityId: row.id,
      after: row,
    });
    return row;
  });
}

export function update(
  id: string,
  input: { code?: string; name?: string; client?: string | null },
  actor: AuditActor,
) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.project.findUnique({ where: { id } });
    if (!before) throw new NotFoundError('Project not found');
    const row = await tx.project.update({
      where: { id },
      data: { ...input, ...(input.client !== undefined ? { client: input.client || null } : {}) },
    });
    await recordAudit(tx, {
      ...actor,
      action: 'project.updated',
      entityType: 'Project',
      entityId: id,
      before,
      after: row,
    });
    return row;
  });
}

export function setActive(id: string, isActive: boolean, actor: AuditActor) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.project.findUnique({ where: { id } });
    if (!before) throw new NotFoundError('Project not found');
    const row = await tx.project.update({ where: { id }, data: { isActive } });
    await recordAudit(tx, {
      ...actor,
      action: isActive ? 'project.activated' : 'project.deactivated',
      entityType: 'Project',
      entityId: id,
      before: { isActive: before.isActive },
      after: { isActive },
    });
    return row;
  });
}
