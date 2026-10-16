import type { PermissionKey } from '../../core/permissions';

/** Anyone who works with expenses may read master data (projects, categories) for pickers and filters. */
export const EXPENSE_READ_ACCESS: PermissionKey[] = [
  'expense.create',
  'expense.view.own',
  'expense.view.all',
  'expense.approve',
  'expense.master.manage',
  'expense.approvalMatrix.manage',
  'expense.referenceFormat.manage',
  'expense.reports.view',
  'expense.payment.record',
];
