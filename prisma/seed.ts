/**
 * Idempotent seed: permissions sync, system roles, admin user, settings,
 * expense categories, default reference format and a sample approval matrix.
 * Safe to run repeatedly; never overwrites admin edits to existing rows (except system role names).
 */
import { PrismaClient } from '@prisma/client';
import { hash } from '@node-rs/argon2';
import { ALL_PERMISSION_KEYS, type PermissionKey } from '../src/core/permissions/registry';
import { syncPermissions } from '../src/core/permissions';
import { seedExpenseData } from './seed-expense';

const prisma = new PrismaClient();

const SYSTEM_ROLES: { name: string; description: string; permissions: readonly PermissionKey[] }[] = [
  { name: 'Super Admin', description: 'Full access to every module', permissions: ALL_PERMISSION_KEYS },
  // {
  //   name: 'Director',
  //   description: 'Approves expenses, views all expenses, reports and the director dashboard',
  //   permissions: ['expense.approve', 'expense.view.all', 'expense.view.own', 'expense.reports.view', 'dashboard.director.view', 'account.view.all'],
  // },
  // {
  //   name: 'Finance',
  //   description: 'Records payments, manages bank accounts and top-ups, views all expenses and reports, approves',
  //   permissions: [
  //     'expense.payment.record',
  //     'expense.view.all',
  //     'expense.view.own',
  //     'expense.reports.view',
  //     'expense.approve',
  //     'account.manage',
  //     'account.view.all',
  //   ],
  // },
//  { name: 'Approver', description: 'Approves expenses routed to them', permissions: ['expense.approve', 'expense.view.own'] },
  //{ name: 'Staff', description: 'Raises and tracks own expenses', permissions: ['expense.create', 'expense.view.own'] },
  {
    name: 'Expense Officer',
    description: 'Raises expenses on the desktop, paid from any office or company bank account',
    permissions: ['expense.create.anyAccount', 'expense.view.own'],
  },
];

async function seedRoles(): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const r of SYSTEM_ROLES) {
    const existing = await prisma.role.findUnique({ where: { name: r.name } });
    const role =
      existing ??
      (await prisma.role.create({
        data: {
          name: r.name,
          description: r.description,
          isSystem: true,
          permissions: { create: r.permissions.map((permissionKey) => ({ permissionKey })) },
        },
      }));
    if (existing && !existing.isSystem) await prisma.role.update({ where: { id: existing.id }, data: { isSystem: true } });
    // Super Admin always holds every permission (new keys get added on each seed).
    if (r.name === 'Super Admin') {
      await prisma.rolePermission.createMany({
        data: ALL_PERMISSION_KEYS.map((permissionKey) => ({ roleId: role.id, permissionKey })),
        skipDuplicates: true,
      });
    }
    ids.set(r.name, role.id);
  }
  return ids;
}

// async function seedAdmin(superAdminRoleId: string): Promise<void> {
//   const username = process.env.SEED_ADMIN_USERNAME?.trim().toLowerCase();
//   const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
//   const password = process.env.SEED_ADMIN_PASSWORD;
//   if (!username || !email || !password) {
//     console.warn('⚠ SEED_ADMIN_* not set; skipping admin user');
//     return;
//   }
//   const existing = await prisma.user.findFirst({ where: { OR: [{ username }, { email }] } });
//   if (existing) {
//     await prisma.userRole.upsert({
//       where: { userId_roleId: { userId: existing.id, roleId: superAdminRoleId } },
//       create: { userId: existing.id, roleId: superAdminRoleId },
//       update: {},
//     });
//     console.log(`✓ Admin user "${existing.username}" already exists`);
//     return;
//   }
//   await prisma.user.create({
//     data: {
//       username,
//       email,
//       fullName: 'System Administrator',
//       passwordHash: await hash(password),
//       mustChangePassword: true,
//       roles: { create: { roleId: superAdminRoleId } },
//     },
//   });
//   console.log(`✓ Created admin user "${username}" (must change password on first login)`);
// }

async function main(): Promise<void> {
  await syncPermissions(prisma);
  console.log(`✓ Synced ${ALL_PERMISSION_KEYS.length} permissions`);
  const roles = await seedRoles();
  console.log(`✓ System roles: ${[...roles.keys()].join(', ')}`);
  //await seedAdmin(roles.get('Super Admin') as string);
  await seedExpenseData(prisma, roles);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
