import type { Expense } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { isEligible } from '../approvals/engine';

/**
 * Object-level read access to an expense:
 * - own expense (expense.view.own or expense.create)
 * - expense.view.all
 * - approvers: acted on a step, or eligible at the current level
 * - payment recorders: APPROVED / PAID expenses
 */
export async function canViewExpense(
  auth: AuthContext,
  e: Pick<Expense, 'id' | 'submittedById' | 'status' | 'currentCycle' | 'currentLevel'>,
): Promise<boolean> {
  const p = auth.permissions;
  if (p.has('expense.view.all')) return true;
  if (e.submittedById === auth.user.id && (p.has('expense.view.own') || p.has('expense.create'))) return true;
  if (p.has('expense.payment.record') && (e.status === 'APPROVED' || e.status === 'PAID')) return true;
  if (p.has('expense.approve')) {
    const acted = await prisma.expenseApprovalStep.count({ where: { expenseId: e.id, actedById: auth.user.id } });
    if (acted > 0) return true;
    if (e.status === 'PENDING_APPROVAL' && e.currentLevel !== null) {
      const step = await prisma.expenseApprovalStep.findUnique({
        where: { expenseId_cycle_levelNo: { expenseId: e.id, cycle: e.currentCycle, levelNo: e.currentLevel } },
      });
      if (step && (await isEligible(prisma, step, e.submittedById, auth.user.id))) return true;
    }
  }
  return false;
}
