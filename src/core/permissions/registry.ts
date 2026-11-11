/**
 * Code-defined permission keys (`module.resource.action`). Synced to the Permission table on startup.
 * New modules (e.g. CIMES Planner) add their keys here.
 */
export const PERMISSIONS = {
  'admin.users.view': { label: 'View users', group: 'Administration' },
  'admin.users.manage': { label: 'Create and manage users', group: 'Administration' },
  'admin.roles.view': { label: 'View roles', group: 'Administration' },
  'admin.roles.manage': { label: 'Create and manage roles and permissions', group: 'Administration' },
  'admin.audit.view': { label: 'View audit log', group: 'Administration' },
  'admin.settings.manage': { label: 'Manage system settings', group: 'Administration' },

  'expense.master.manage': { label: 'Manage projects and categories', group: 'Expenses: setup' },
  'expense.approvalMatrix.manage': { label: 'Manage the approval matrix', group: 'Expenses: setup' },
  'expense.referenceFormat.manage': { label: 'Manage reference number formats', group: 'Expenses: setup' },

  'expense.create': { label: 'Raise expenses (own)', group: 'Expenses' },
  'expense.create.anyAccount': { label: 'Raise expenses on the desktop, paid from any bank account', group: 'Expenses' },
  'expense.view.own': { label: 'View own expenses', group: 'Expenses' },
  'expense.view.all': { label: 'View all expenses', group: 'Expenses' },
  'expense.approve': { label: 'Eligible to approve expenses', group: 'Expenses' },
  'expense.payment.record': { label: 'Record payments', group: 'Expenses' },
  'expense.cancel': { label: 'Cancel approved expenses', group: 'Expenses' },
  'expense.reports.view': { label: 'View expense reports', group: 'Expenses: reporting' },

  'account.manage': { label: 'Manage bank accounts, raise top-ups and company-account adjustments, record project income', group: 'Accounts' },
  'account.view.all': { label: 'View all office account summaries', group: 'Accounts' },

  'dashboard.director.view': { label: 'View director dashboard', group: 'Dashboards' },
} as const satisfies Record<string, { label: string; group: string }>;

export type PermissionKey = keyof typeof PERMISSIONS;

export const ALL_PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];

export function isPermissionKey(key: string): key is PermissionKey {
  return Object.prototype.hasOwnProperty.call(PERMISSIONS, key);
}

export interface PermissionGroup {
  group: string;
  permissions: { key: PermissionKey; label: string }[];
}

export function groupedPermissions(): PermissionGroup[] {
  const groups = new Map<string, PermissionGroup>();
  for (const key of ALL_PERMISSION_KEYS) {
    const { label, group } = PERMISSIONS[key];
    const g = groups.get(group) ?? { group, permissions: [] };
    g.permissions.push({ key, label });
    groups.set(group, g);
  }
  return [...groups.values()];
}
