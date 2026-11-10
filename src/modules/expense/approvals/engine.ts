import type { ApproverType, Expense } from '@prisma/client';
import type { Db, Tx } from '../../../core/db';
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from '../../../core/http';
import { recordAudit, type AuditActor } from '../../audit';
import { postBankCharge } from '../bankCharges';
import { generateReference } from '../references/service';
import { resolveRule } from './resolve';

export interface StepTarget {
  approverType: ApproverType;
  roleId: string | null;
  userId: string | null;
}

/**
 * Eligible approvers for a step: active users matching the level's role/user, holding `expense.approve`
 * through an active role, and never the submitter.
 */
export async function eligibleApproverIds(db: Db, step: StepTarget, submitterId: string): Promise<string[]> {
  return matchingApprovers(db, step, { id: { not: submitterId } });
}

async function matchingApprovers(
  db: Db,
  step: StepTarget,
  idFilter: { id: { not: string } } | { id: string },
): Promise<string[]> {
  const target =
    step.approverType === 'USER'
      ? { id: step.userId ?? undefined }
      : { roles: { some: { roleId: step.roleId ?? undefined, role: { isActive: true } } } };
  if ((step.approverType === 'USER' && !step.userId) || (step.approverType === 'ROLE' && !step.roleId))
    return [];
  const users = await db.user.findMany({
    where: {
      isActive: true,
      AND: [
        idFilter,
        target,
        {
          roles: {
            some: { role: { isActive: true, permissions: { some: { permissionKey: 'expense.approve' } } } },
          },
        },
      ],
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/** Would `userId` be an approver at this level if it were not their own request? */
async function submitterMatchesLevel(db: Db, step: StepTarget, userId: string): Promise<boolean> {
  return (await matchingApprovers(db, step, { id: userId })).length > 0;
}

export async function isEligible(
  db: Db,
  step: StepTarget,
  submitterId: string,
  userId: string,
): Promise<boolean> {
  if (userId === submitterId) return false;
  return (await eligibleApproverIds(db, step, submitterId)).includes(userId);
}

/**
 * On submit: resolve the matrix rule and snapshot its levels as a new cycle. Blocks when no rule matches
 * or any level has no eligible approver (never silently skips).
 *
 * Exception for top-ups: leading levels the submitter belongs to (e.g. Finance raising a top-up for a
 * user's account) are recorded as approved by the submitter, so the request goes straight to the next
 * level (the Director). At least one level must remain for someone else.
 */
export async function snapshotSteps(
  tx: Tx,
  expense: Expense,
): Promise<{ ruleId: string; cycle: number; startLevel: number }> {
  const category = await tx.expenseCategory.findUniqueOrThrow({ where: { id: expense.categoryId } });
  const rules = await tx.approvalRule.findMany({
    where: { isActive: true },
    include: { levels: { orderBy: { levelNo: 'asc' } } },
  });
  const rule = resolveRule(rules, {
    requestType: expense.requestType,
    scope: expense.scope,
    categoryId: expense.categoryId,
    categoryParentId: category.parentId,
    // Bands are in LKR; USD requests use their LKR value.
    amount: expense.amountLkr,
  });
  if (!rule) throw new BusinessRuleError('No approval rule configured');
  if (rule.levels.length === 0) throw new BusinessRuleError(`Approval rule "${rule.name}" has no levels`);

  const autoLevels = new Set<number>();
  if (expense.requestType === 'TOP_UP') {
    for (const level of rule.levels.slice(0, -1)) {
      if (!(await submitterMatchesLevel(tx, level, expense.submittedById))) break;
      autoLevels.add(level.levelNo);
    }
  }

  for (const level of rule.levels) {
    if (autoLevels.has(level.levelNo)) continue;
    const eligible = await eligibleApproverIds(tx, level, expense.submittedById);
    if (eligible.length === 0) {
      throw new BusinessRuleError(
        `No eligible approver for level ${level.levelNo} (${level.label}). You cannot approve your own request; ask an administrator to update the approval matrix.`,
        { levelNo: level.levelNo, label: level.label, ruleId: rule.id },
      );
    }
  }

  const cycle = expense.currentCycle + 1;
  const now = new Date();
  await tx.expenseApprovalStep.createMany({
    data: rule.levels.map((l) => ({
      expenseId: expense.id,
      cycle,
      levelNo: l.levelNo,
      label: l.label,
      approverType: l.approverType,
      roleId: l.roleId,
      userId: l.userId,
      ...(autoLevels.has(l.levelNo)
        ? {
            status: 'APPROVED' as const,
            actedById: expense.submittedById,
            actedAt: now,
            comment: 'Raised at this level',
          }
        : {}),
    })),
  });
  const startLevel = rule.levels.find((l) => !autoLevels.has(l.levelNo))!.levelNo;
  return { ruleId: rule.id, cycle, startLevel };
}

export type ApprovalAction = 'approve' | 'reject' | 'return';

export interface ActInput {
  expenseId: string;
  action: ApprovalAction;
  comment?: string;
  version: number;
  actor: AuditActor & { actorId: string };
  /** Caller holds expense.approve (from the auth context). */
  hasApprovePermission: boolean;
}

export interface ActResult {
  expense: Expense;
  levelNo: number;
  finalApproval: boolean;
  referenceNo: string | null;
}

/** Applies an approval action to the current level. Runs inside the caller's transaction. */
export async function act(tx: Tx, input: ActInput): Promise<ActResult> {
  const expense = await tx.expense.findUnique({ where: { id: input.expenseId } });
  if (!expense) throw new NotFoundError('Expense not found');
  if (expense.version !== input.version) {
    throw new ConflictError('This expense was changed by someone else. Refresh and try again.', {
      currentVersion: expense.version,
    });
  }
  if (expense.status !== 'PENDING_APPROVAL' || expense.currentLevel === null) {
    throw new BusinessRuleError('This expense is not awaiting approval');
  }
  if (!input.hasApprovePermission) throw new ForbiddenError('You are not allowed to approve expenses');
  if (expense.submittedById === input.actor.actorId)
    throw new ForbiddenError('You cannot approve your own expense');

  const step = await tx.expenseApprovalStep.findUnique({
    where: {
      expenseId_cycle_levelNo: {
        expenseId: expense.id,
        cycle: expense.currentCycle,
        levelNo: expense.currentLevel,
      },
    },
  });
  if (!step || step.status !== 'PENDING')
    throw new BusinessRuleError('This expense is not awaiting approval');
  if (!(await isEligible(tx, step, expense.submittedById, input.actor.actorId))) {
    throw new ForbiddenError(`You are not an approver for the current level (${step.label})`);
  }

  const now = new Date();
  const comment = input.comment?.trim() || null;
  const nextLevel = await tx.expenseApprovalStep.findFirst({
    where: { expenseId: expense.id, cycle: expense.currentCycle, levelNo: { gt: step.levelNo } },
    orderBy: { levelNo: 'asc' },
  });
  const finalApproval = input.action === 'approve' && !nextLevel;

  // Optimistic concurrency: only one actor can move the expense from this version.
  const bumped = await tx.expense.updateMany({
    where: { id: expense.id, version: input.version, status: 'PENDING_APPROVAL' },
    data: { version: { increment: 1 } },
  });
  if (bumped.count !== 1)
    throw new ConflictError('This expense was changed by someone else. Refresh and try again.');

  await tx.expenseApprovalStep.update({
    where: { id: step.id },
    data: {
      status: input.action === 'approve' ? 'APPROVED' : input.action === 'reject' ? 'REJECTED' : 'RETURNED',
      actedById: input.actor.actorId,
      actedAt: now,
      comment,
    },
  });

  let referenceNo: string | null = null;
  let updated: Expense;
  if (input.action === 'approve' && nextLevel) {
    updated = await tx.expense.update({
      where: { id: expense.id },
      data: { currentLevel: nextLevel.levelNo },
    });
  } else if (finalApproval) {
    const ref = await generateReference(tx, expense, now);
    referenceNo = ref.referenceNo;
    // Adjustments, transfers and income already happened at the bank: final approval posts them to the
    // account(s) (PAID) on the statement date. Everything else waits for a payment to be recorded.
    const posted =
      expense.requestType === 'ADJUSTMENT' ||
      expense.requestType === 'TRANSFER' ||
      expense.requestType === 'INCOME';
    const statementDate = `${expense.expenseDate.toISOString().slice(0, 10)}T12:00:00+05:30`;
    updated = await tx.expense.update({
      where: { id: expense.id },
      data: {
        status: posted ? 'PAID' : 'APPROVED',
        approvedAt: now,
        currentLevel: null,
        referenceNo,
        ...(posted ? { paidAt: new Date(statementDate) } : {}),
      },
    });
    // The bank's fee for a transfer leaves the sending account together with the transfer.
    if (expense.requestType === 'TRANSFER' && expense.bankCharge && expense.fromAccountId) {
      const from = await tx.bankAccount.findUniqueOrThrow({ where: { id: expense.fromAccountId } });
      await postBankCharge(tx, {
        parent: { id: expense.id, referenceNo },
        account: from,
        amount: expense.bankCharge,
        rate: expense.exchangeRate,
        expenseDate: expense.expenseDate,
        paidAt: new Date(statementDate),
        submittedById: expense.submittedById,
        actor: input.actor,
      });
    }
  } else {
    await tx.expenseApprovalStep.updateMany({
      where: { expenseId: expense.id, cycle: expense.currentCycle, status: 'PENDING' },
      data: { status: 'SKIPPED' },
    });
    updated = await tx.expense.update({
      where: { id: expense.id },
      data: { status: input.action === 'reject' ? 'REJECTED' : 'RETURNED', currentLevel: null },
    });
  }

  const action =
    input.action === 'approve'
      ? finalApproval
        ? 'expense.approved'
        : 'expense.stepApproved'
      : input.action === 'reject'
        ? 'expense.rejected'
        : 'expense.returned';
  await recordAudit(tx, {
    ...input.actor,
    action,
    entityType: 'Expense',
    entityId: expense.id,
    before: { status: expense.status, currentLevel: expense.currentLevel },
    after: {
      status: updated.status,
      currentLevel: updated.currentLevel,
      levelNo: step.levelNo,
      label: step.label,
      ...(referenceNo ? { referenceNo } : {}),
    },
    comment,
  });

  return { expense: updated, levelNo: step.levelNo, finalApproval, referenceNo };
}
