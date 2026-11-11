import type { PermissionKey } from '../../core/permissions';

/** Anyone who works with expenses may read master data (projects, categories) for pickers and filters. */
export const EXPENSE_READ_ACCESS: PermissionKey[] = [
  'expense.create',
  'expense.create.anyAccount',
  'expense.view.own',
  'expense.view.all',
  'expense.approve',
  'expense.master.manage',
  'expense.approvalMatrix.manage',
  'expense.referenceFormat.manage',
  'expense.reports.view',
  'expense.payment.record',
  'account.manage',
  'account.view.all',
];

export const REQUEST_TYPES = ['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME'] as const;
export type RequestTypeKey = (typeof REQUEST_TYPES)[number];

export const REQUEST_TYPE_LABEL: Record<RequestTypeKey, string> = {
  EXPENSE: 'Expense',
  TOP_UP: 'Top-up',
  ADJUSTMENT: 'Adjustment',
  TRANSFER: 'Transfer',
  INCOME: 'Income',
};
