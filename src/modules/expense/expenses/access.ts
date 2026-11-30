import type { Expense } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { isHolder } from '../accounts/service';
import { isEligible } from '../approvals/engine';

/**
 * Object-level read access to an expense / top-up / adjustment:
 * - own request (expense.view.own or expense.create)
 * - expense.view.all
 * - entries on an account: its current holders, account.view.all, account.manage
 * - approvers: acted on a step, or eligible at the current level
 * - holders of an office account that paid part of it
 * - payment recorders: APPROVED / PARTIALLY_PAID / PAID requests
 */
export async function canViewExpense(
  auth: AuthContext,
  e: Pick<
    Expense,
    'id' | 'submittedById' | 'status' | 'currentCycle' | 'currentLevel' | 'bankAccountId' | 'fromAccountId'
  >,
): Promise<boolean> {
  const p = auth.permissions;
  if (p.has('expense.view.all')) return true;
  if (
    e.submittedById === auth.user.id &&
    (p.has('expense.view.own') ||
      p.has('expense.create') ||
      p.has('expense.create.anyAccount') ||
      p.has('account.manage'))
  )
    return true;
  // Transfers touch two accounts: holders of either side can see them.
  const accountIds = [e.bankAccountId, e.fromAccountId].filter((x): x is string => !!x);
  if (accountIds.length) {
    if (p.has('account.view.all') || p.has('account.manage')) return true;
    for (const id of accountIds) if (await isHolder(prisma, id, auth.user.id)) return true;
  }
  if (p.has('expense.payment.record') && ['APPROVED', 'PARTIALLY_PAID', 'PAID'].includes(e.status)) return true;
  // Split payments: the paying accounts need not be the account it is booked on.
  if (e.status === 'PARTIALLY_PAID' || e.status === 'PAID') {
    const paidBy = await prisma.payment.count({
      where: {
        expenseId: e.id,
        bankAccount: { assignments: { some: { userId: auth.user.id, unassignedAt: null } } },
      },
    });
    if (paidBy > 0) return true;
  }
  if (p.has('expense.approve')) {
    const acted = await prisma.expenseApprovalStep.count({
      where: { expenseId: e.id, actedById: auth.user.id },
    });
    if (acted > 0) return true;
    if (e.status === 'PENDING_APPROVAL' && e.currentLevel !== null) {
      const step = await prisma.expenseApprovalStep.findUnique({
        where: {
          expenseId_cycle_levelNo: { expenseId: e.id, cycle: e.currentCycle, levelNo: e.currentLevel },
        },
      });
      if (step && (await isEligible(prisma, step, e.submittedById, auth.user.id))) return true;
    }
  }
  return false;
}
