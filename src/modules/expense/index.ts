import './events';
import { prisma } from '../../core/db';
import { registerFileOwner } from '../files';
import { canViewExpense } from './expenses/access';
import { EXPENSE_OWNER } from './expenses/service';
import { PAYMENT_OWNER } from './payments/service';

export { accountsRoutes } from './accounts/routes';
export { approvalRulesRoutes, approvalsRoutes } from './approvals/routes';
export { categoriesRoutes } from './categories/routes';
export { expensesRoutes } from './expenses/routes';
export { projectsRoutes } from './projects/routes';
export { referenceFormatsRoutes } from './references/routes';
export { dashboardRoutes, reportsRoutes } from './reports/routes';
export { eligibleApproverIds } from './approvals/engine';
export type { ExpenseEventBase } from './events';
export { registerExpenseNotifications } from './notifications';

/** Registers the expense module's file-access policies with the core files module. */
export function registerExpenseModule(): void {
  registerFileOwner(EXPENSE_OWNER, {
    kinds: ['RECEIPT', 'PRODUCT_PHOTO', 'OTHER'],
    canUpload: (auth) => auth.permissions.has('expense.create') || auth.permissions.has('account.manage'),
    canView: async (auth, ownerId) => {
      const e = await prisma.expense.findUnique({ where: { id: ownerId } });
      return !!e && canViewExpense(auth, e);
    },
  });
  registerFileOwner(PAYMENT_OWNER, {
    kinds: ['PAYMENT_SLIP'],
    canUpload: (auth) =>
      auth.permissions.has('expense.payment.record') || auth.permissions.has('expense.create'),
    canView: async (auth, ownerId) => {
      const p = await prisma.payment.findUnique({ where: { id: ownerId }, include: { expense: true } });
      return !!p && canViewExpense(auth, p.expense);
    },
  });
}
