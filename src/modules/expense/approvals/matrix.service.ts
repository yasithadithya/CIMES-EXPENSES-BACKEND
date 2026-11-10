import type { Prisma } from '@prisma/client';
import { prisma, type Tx } from '../../../core/db';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../core/http';
import { recordAudit, type AuditActor } from '../../audit';
import { bandsOverlap, levelsContiguous, sameMatchKey } from './resolve';

export interface LevelInput {
  levelNo: number;
  approverType: 'ROLE' | 'USER';
  roleId?: string | null;
  userId?: string | null;
  label: string;
}

export interface RuleInput {
  name: string;
  requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME' | 'ANY';
  scope: 'PROJECT' | 'GENERAL' | 'ANY';
  categoryId: string | null;
  minAmount: string;
  maxAmount: string | null;
  priority: number;
  isActive: boolean;
  levels: LevelInput[];
}

export const ruleInclude = {
  category: { select: { id: true, code: true, name: true } },
  levels: { orderBy: { levelNo: 'asc' } },
} as const satisfies Prisma.ApprovalRuleInclude;

type RuleRow = Prisma.ApprovalRuleGetPayload<{ include: typeof ruleInclude }>;

/** Adds role/user names to levels for display. */
async function decorate(rows: RuleRow[]) {
  const roleIds = rows.flatMap((r) => r.levels.map((l) => l.roleId)).filter((x): x is string => !!x);
  const userIds = rows.flatMap((r) => r.levels.map((l) => l.userId)).filter((x): x is string => !!x);
  const [roles, users] = await Promise.all([
    prisma.role.findMany({
      where: { id: { in: roleIds } },
      select: { id: true, name: true, isActive: true },
    }),
    prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, fullName: true, isActive: true },
    }),
  ]);
  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const userMap = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => ({
    ...r,
    levels: r.levels.map((l) => ({
      ...l,
      role: l.roleId ? (roleMap.get(l.roleId) ?? null) : null,
      user: l.userId ? (userMap.get(l.userId) ?? null) : null,
    })),
  }));
}

export async function list() {
  const rows = await prisma.approvalRule.findMany({
    include: ruleInclude,
    orderBy: [{ isActive: 'desc' }, { requestType: 'asc' }, { scope: 'asc' }, { minAmount: 'asc' }],
  });
  return decorate(rows);
}

export async function get(id: string) {
  const row = await prisma.approvalRule.findUnique({ where: { id }, include: ruleInclude });
  if (!row) throw new NotFoundError('Approval rule not found');
  return (await decorate([row]))[0]!;
}

function levelError(message: string): ValidationError {
  return new ValidationError(message, { body: { formErrors: [], fieldErrors: { levels: [message] } } });
}

async function validateRule(tx: Tx, input: RuleInput, selfId?: string): Promise<void> {
  if (input.maxAmount !== null && Number(input.maxAmount) <= Number(input.minAmount)) {
    throw new ValidationError('Maximum must be greater than minimum', {
      body: { formErrors: [], fieldErrors: { maxAmount: ['Maximum must be greater than minimum'] } },
    });
  }
  if (!levelsContiguous(input.levels.map((l) => l.levelNo)))
    throw levelError('Levels must be numbered 1, 2, 3… with no gaps');
  for (const l of input.levels) {
    if (l.approverType === 'ROLE') {
      if (!l.roleId) throw levelError(`Level ${l.levelNo}: choose a role`);
      const role = await tx.role.findUnique({ where: { id: l.roleId } });
      if (!role || !role.isActive) throw levelError(`Level ${l.levelNo}: role not found or inactive`);
    } else {
      if (!l.userId) throw levelError(`Level ${l.levelNo}: choose a user`);
      const user = await tx.user.findUnique({ where: { id: l.userId } });
      if (!user || !user.isActive) throw levelError(`Level ${l.levelNo}: user not found or inactive`);
    }
  }
  if (input.categoryId) {
    const cat = await tx.expenseCategory.findUnique({ where: { id: input.categoryId } });
    if (!cat) throw new ValidationError('Category not found');
  }
  if (!input.isActive) return;
  const others = await tx.approvalRule.findMany({
    where: { isActive: true, ...(selfId ? { id: { not: selfId } } : {}) },
  });
  const clash = others.find((o) => sameMatchKey(o, input) && bandsOverlap(o, input));
  if (clash) {
    throw new BusinessRuleError(
      `Amount band overlaps rule "${clash.name}" for the same request type, scope and category`,
      { conflictingRuleId: clash.id },
    );
  }
}

function ruleData(input: RuleInput) {
  return {
    name: input.name,
    requestType: input.requestType,
    scope: input.scope,
    categoryId: input.categoryId,
    minAmount: input.minAmount,
    maxAmount: input.maxAmount,
    priority: input.priority,
    isActive: input.isActive,
  };
}

function levelData(levels: LevelInput[]) {
  return levels.map((l) => ({
    levelNo: l.levelNo,
    approverType: l.approverType,
    roleId: l.approverType === 'ROLE' ? (l.roleId ?? null) : null,
    userId: l.approverType === 'USER' ? (l.userId ?? null) : null,
    label: l.label,
  }));
}

export async function create(input: RuleInput, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    await validateRule(tx, input);
    const r = await tx.approvalRule.create({
      data: { ...ruleData(input), levels: { create: levelData(input.levels) } },
      include: ruleInclude,
    });
    await recordAudit(tx, {
      ...actor,
      action: 'approvalRule.created',
      entityType: 'ApprovalRule',
      entityId: r.id,
      after: r,
    });
    return r;
  });
  return (await decorate([row]))[0]!;
}

/** Replaces the rule and its levels. In-flight expenses keep their snapshot and are unaffected. */
export async function update(id: string, input: RuleInput, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.approvalRule.findUnique({ where: { id }, include: ruleInclude });
    if (!before) throw new NotFoundError('Approval rule not found');
    await validateRule(tx, input, id);
    await tx.approvalRuleLevel.deleteMany({ where: { ruleId: id } });
    const r = await tx.approvalRule.update({
      where: { id },
      data: { ...ruleData(input), levels: { create: levelData(input.levels) } },
      include: ruleInclude,
    });
    await recordAudit(tx, {
      ...actor,
      action: 'approvalRule.updated',
      entityType: 'ApprovalRule',
      entityId: id,
      before,
      after: r,
    });
    return r;
  });
  return (await decorate([row]))[0]!;
}

export async function setActive(id: string, isActive: boolean, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.approvalRule.findUnique({ where: { id }, include: ruleInclude });
    if (!before) throw new NotFoundError('Approval rule not found');
    if (isActive) {
      await validateRule(
        tx,
        {
          ...before,
          minAmount: before.minAmount.toString(),
          maxAmount: before.maxAmount?.toString() ?? null,
          isActive: true,
          levels: before.levels,
        },
        id,
      );
    }
    const r = await tx.approvalRule.update({ where: { id }, data: { isActive }, include: ruleInclude });
    await recordAudit(tx, {
      ...actor,
      action: isActive ? 'approvalRule.activated' : 'approvalRule.deactivated',
      entityType: 'ApprovalRule',
      entityId: id,
      before: { isActive: before.isActive },
      after: { isActive },
    });
    return r;
  });
  return (await decorate([row]))[0]!;
}
