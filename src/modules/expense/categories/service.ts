import type { CategoryAppliesTo, CategoryKind } from '@prisma/client';
import { prisma, type Tx } from '../../../core/db';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../core/http';
import { recordAudit, type AuditActor } from '../../audit';

export interface CategoryInput {
  code: string;
  name: string;
  parentId?: string | null;
  appliesTo: CategoryAppliesTo;
  kind: CategoryKind;
  sortOrder: number;
}

/** A child may only narrow its parent's scope (BOTH parent allows anything). */
function compatible(parent: CategoryAppliesTo, child: CategoryAppliesTo): boolean {
  return parent === 'BOTH' || parent === child;
}

async function assertParent(
  tx: Tx,
  parentId: string | null | undefined,
  selfId: string | null,
  child: CategoryAppliesTo,
  kind?: CategoryKind,
) {
  if (!parentId) return;
  if (parentId === selfId) throw new ValidationError('A category cannot be its own parent');
  const parent = await tx.expenseCategory.findUnique({ where: { id: parentId } });
  if (!parent) throw new ValidationError('Parent category not found');
  if (parent.parentId) throw new BusinessRuleError('Only one level of sub-categories is allowed');
  if (kind && parent.kind !== kind)
    throw new BusinessRuleError('A sub-category must be used for the same request type as its parent');
  if (!compatible(parent.appliesTo, child)) {
    throw new BusinessRuleError(`A sub-category of a ${parent.appliesTo} category cannot apply to ${child}`);
  }
  if (selfId) {
    const kids = await tx.expenseCategory.count({ where: { parentId: selfId } });
    if (kids > 0)
      throw new BusinessRuleError('A category with sub-categories cannot itself become a sub-category');
  }
}

/** Top-level categories with their children. */
export async function tree(isActive?: boolean) {
  const rows = await prisma.expenseCategory.findMany({
    where: isActive === undefined ? {} : { isActive },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
  return rows
    .filter((r) => !r.parentId)
    .map((t) => ({ ...t, children: rows.filter((r) => r.parentId === t.id) }));
}

export function create(input: CategoryInput, actor: AuditActor) {
  return prisma.$transaction(async (tx) => {
    await assertParent(tx, input.parentId, null, input.appliesTo, input.kind);
    const row = await tx.expenseCategory.create({ data: { ...input, parentId: input.parentId ?? null } });
    await recordAudit(tx, {
      ...actor,
      action: 'category.created',
      entityType: 'ExpenseCategory',
      entityId: row.id,
      after: row,
    });
    return row;
  });
}

export function update(id: string, input: Partial<CategoryInput>, actor: AuditActor) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.expenseCategory.findUnique({ where: { id } });
    if (!before) throw new NotFoundError('Category not found');
    const nextApplies = input.appliesTo ?? before.appliesTo;
    const nextParent = input.parentId === undefined ? before.parentId : input.parentId;
    const nextKind = input.kind ?? before.kind;
    await assertParent(tx, nextParent, before.id, nextApplies, nextKind);
    if (input.kind && input.kind !== before.kind) {
      const kids = await tx.expenseCategory.count({ where: { parentId: before.id } });
      if (kids > 0)
        throw new BusinessRuleError(
          'Change the sub-categories first; a parent and its sub-categories must share a type',
        );
    }
    if (input.appliesTo) {
      const kids = await tx.expenseCategory.findMany({ where: { parentId: before.id } });
      if (kids.some((k) => !compatible(nextApplies, k.appliesTo))) {
        throw new BusinessRuleError('Sub-categories would no longer match this scope; update them first');
      }
    }
    const row = await tx.expenseCategory.update({ where: { id }, data: input });
    await recordAudit(tx, {
      ...actor,
      action: 'category.updated',
      entityType: 'ExpenseCategory',
      entityId: id,
      before,
      after: row,
    });
    return row;
  });
}

export function setActive(id: string, isActive: boolean, actor: AuditActor) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.expenseCategory.findUnique({ where: { id } });
    if (!before) throw new NotFoundError('Category not found');
    const row = await tx.expenseCategory.update({ where: { id }, data: { isActive } });
    await recordAudit(tx, {
      ...actor,
      action: isActive ? 'category.activated' : 'category.deactivated',
      entityType: 'ExpenseCategory',
      entityId: id,
      before: { isActive: before.isActive },
      after: { isActive },
    });
    return row;
  });
}
