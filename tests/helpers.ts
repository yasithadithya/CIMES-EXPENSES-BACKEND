import { randomUUID } from 'node:crypto';
import type { AuthContext } from '../src/core/auth';
import * as expenses from '../src/modules/expense/expenses/service';
import { prisma } from '../src/core/db';
import type { PermissionKey } from '../src/core/permissions';
import { syncPermissions } from '../src/core/permissions';

export { prisma };

const TABLES = [
  'Payment',
  'BankAccountAssignment',
  'BankAccount',
  'ExpenseApprovalStep',
  'ExpenseLine',
  'Expense',
  'ApprovalRuleLevel',
  'ApprovalRule',
  'ReferenceFormat',
  'ReferenceSequence',
  'ExpenseCategory',
  'Project',
  'File',
  'Notification',
  'PushSubscription',
  'AuditLog',
  'RefreshToken',
  'PasswordResetToken',
  'UserRole',
  'RolePermission',
  'Role',
  'User',
  'Setting',
];

export async function resetDb(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );
  await syncPermissions(prisma);
}

export async function makeRole(name: string, permissions: PermissionKey[]) {
  return prisma.role.create({
    data: { name, permissions: { create: permissions.map((permissionKey) => ({ permissionKey })) } },
  });
}

let n = 0;
export async function makeUser(roleIds: string[], name = `user${++n}`) {
  return prisma.user.create({
    data: {
      username: `${name}-${n}`,
      email: `${name}-${n}@test.local`,
      fullName: name,
      passwordHash: 'x',
      roles: { create: roleIds.map((roleId) => ({ roleId })) },
    },
  });
}

/** Builds an AuthContext from the user's current role permissions (as `authenticate` would). */
export async function authFor(userId: string): Promise<AuthContext> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const rows = await prisma.rolePermission.findMany({
    where: { role: { isActive: true, users: { some: { userId } } } },
    select: { permissionKey: true },
  });
  return {
    user: { id: u.id, username: u.username, email: u.email, fullName: u.fullName, mustChangePassword: false },
    permissions: new Set(rows.map((r) => r.permissionKey as PermissionKey)),
  };
}

/** Standard fixture: Staff, Director (×2), Finance, a general category and a two-band matrix. */
export async function standardFixture() {
  await resetDb();
  const staffRole = await makeRole('Staff', ['expense.create', 'expense.view.own']);
  const directorRole = await makeRole('Director', ['expense.approve', 'expense.view.all']);
  const financeRole = await makeRole('Finance', [
    'expense.approve',
    'expense.view.all',
    'expense.payment.record',
  ]);
  const staff = await makeUser([staffRole.id], 'staff');
  const d1 = await makeUser([directorRole.id], 'dir1');
  const d2 = await makeUser([directorRole.id], 'dir2');
  const fin = await makeUser([financeRole.id], 'fin');
  const category = await prisma.expenseCategory.create({
    data: { code: 'OFC', name: 'Office', appliesTo: 'GENERAL' },
  });
  await prisma.referenceFormat.create({ data: { name: 'Default', template: 'CIMES/{YY}/{SEQ:5}' } });
  await prisma.approvalRule.create({
    data: {
      name: 'Low',
      minAmount: '0',
      maxAmount: '50000',
      levels: { create: [{ levelNo: 1, approverType: 'ROLE', roleId: directorRole.id, label: 'Director' }] },
    },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'High',
      minAmount: '50000',
      maxAmount: null,
      levels: {
        create: [
          { levelNo: 1, approverType: 'ROLE', roleId: financeRole.id, label: 'Finance' },
          { levelNo: 2, approverType: 'ROLE', roleId: directorRole.id, label: 'Director' },
        ],
      },
    },
  });
  return { staffRole, directorRole, financeRole, staff, d1, d2, fin, category };
}

/** A finished-uploading, unattached expense file owned by `uploaderId`. */
export async function makeReceipt(uploaderId: string, kind: 'RECEIPT' | 'PRODUCT_PHOTO' = 'RECEIPT') {
  return prisma.file.create({
    data: {
      key: `test/${randomUUID()}.pdf`,
      originalName: kind === 'RECEIPT' ? 'receipt.pdf' : 'photo.jpg',
      mimeType: kind === 'RECEIPT' ? 'application/pdf' : 'image/jpeg',
      size: 1,
      kind,
      ownerType: 'EXPENSE',
      uploadedById: uploaderId,
      status: 'READY',
    },
  });
}

/**
 * `expenses.create`, but an EXPENSE sent with no files gets a receipt attached first,
 * since submitting an expense requires one. Other request types pass through unchanged.
 */
export async function createExpense(
  auth: AuthContext,
  input: Parameters<typeof expenses.create>[1],
): ReturnType<typeof expenses.create> {
  if (input.requestType === 'EXPENSE' && input.fileIds.length === 0)
    input = { ...input, fileIds: [(await makeReceipt(auth.user.id)).id] };
  return expenses.create(auth, input);
}

export function expenseInput(categoryId: string, amount: string) {
  return {
    requestType: 'EXPENSE' as const,
    paymentSource: 'MAIN_ACCOUNT' as const,
    scope: 'GENERAL' as const,
    projectId: null,
    categoryId,
    expenseDate: '2026-10-15',
    amount,
    currency: 'LKR' as 'LKR' | 'USD',
    exchangeRate: null as string | null,
    description: 'Test expense',
    payeeName: 'Payee',
    payeeDetails: null,
    fileIds: [] as string[],
  };
}
