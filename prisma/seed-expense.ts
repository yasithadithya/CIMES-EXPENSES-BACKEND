import type { CategoryAppliesTo, CategoryKind, PrismaClient } from '@prisma/client';

interface CategorySeed {
  code: string;
  name: string;
  appliesTo: CategoryAppliesTo;
  kind?: CategoryKind;
  children?: { code: string; name: string }[];
}

const CATEGORIES: CategorySeed[] = [
  { code: 'SAL', name: 'Salaries', appliesTo: 'GENERAL' },
  { code: 'EPF', name: 'EPF', appliesTo: 'GENERAL' },
  { code: 'ETF', name: 'ETF', appliesTo: 'GENERAL' },
  { code: 'APIT', name: 'APIT', appliesTo: 'GENERAL' },
  { code: 'PETTY', name: 'Petty Cash', appliesTo: 'GENERAL' },
  {
    code: 'PRJ',
    name: 'Project Expenses',
    appliesTo: 'PROJECT',
    children: [
      { code: 'PRJ-MAT', name: 'Materials' },
      { code: 'PRJ-TRN', name: 'Transport' },
      { code: 'PRJ-LAB', name: 'Labour' },
      { code: 'PRJ-MEAL', name: 'Meals' },
      { code: 'PRJ-ACC', name: 'Accommodation' },
    ],
  },
  { code: 'WSC', name: 'Workshop Consumables', appliesTo: 'BOTH' },
  { code: 'OFC', name: 'Office Consumables', appliesTo: 'GENERAL' },
  { code: 'OTH', name: 'Other', appliesTo: 'BOTH' },
  // Used automatically for top-ups (office account funding).
  { code: 'TOPUP', name: 'Office account top-up', appliesTo: 'GENERAL', kind: 'TOP_UP' },
  // Offered on adjustments (bank statement items not raised in the system).
  // ADJ-CHG is also used for the automatic bank charges on payments and transfers.
  { code: 'ADJ-CHG', name: 'Bank charges', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
  { code: 'ADJ-INT', name: 'Interest', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
  { code: 'ADJ-OTH', name: 'Other adjustment', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
  // Used automatically for transfers between accounts.
  { code: 'TRF', name: 'Account transfer', appliesTo: 'GENERAL', kind: 'TRANSFER' },
  // Offered when recording project income (money received for a project).
  { code: 'INC-INV', name: 'Invoice payment', appliesTo: 'PROJECT', kind: 'INCOME' },
  { code: 'INC-ADV', name: 'Advance', appliesTo: 'PROJECT', kind: 'INCOME' },
  { code: 'INC-OTH', name: 'Other income', appliesTo: 'PROJECT', kind: 'INCOME' },
];

async function seedCategories(prisma: PrismaClient): Promise<void> {
  let order = 10;
  for (const c of CATEGORIES) {
    const parent = await prisma.expenseCategory.upsert({
      where: { code: c.code },
      create: { code: c.code, name: c.name, appliesTo: c.appliesTo, kind: c.kind ?? 'EXPENSE', sortOrder: order },
      update: {},
    });
    order += 10;
    let childOrder = 10;
    for (const ch of c.children ?? []) {
      await prisma.expenseCategory.upsert({
        where: { code: ch.code },
        create: { code: ch.code, name: ch.name, appliesTo: c.appliesTo, kind: c.kind ?? 'EXPENSE', parentId: parent.id, sortOrder: childOrder },
        update: {},
      });
      childOrder += 10;
    }
  }
  console.log('✓ Expense categories');
}

async function seedReferenceFormat(prisma: PrismaClient): Promise<void> {
  const count = await prisma.referenceFormat.count();
  if (count === 0) {
    await prisma.referenceFormat.create({ data: { name: 'Default', template: 'CIMES/{YY}/{SEQ:5}', priority: 0 } });
    console.log('✓ Default reference format CIMES/{YY}/{SEQ:5}');
  }
}

/**
 * Sample matrix (only when no rules exist):
 * - Expenses ≤ 50,000 → Director; > 50,000 → Finance then Director.
 * - Top-ups → Finance then Director (Finance-raised top-ups go straight to the Director).
 * - Adjustments → Director.
 * - Transfers between accounts → Director (also added to an existing matrix that has no transfer rule).
 * - Project income → Director (also added to an existing matrix that has no income rule).
 */
async function seedTransferRule(prisma: PrismaClient, director: string): Promise<void> {
  if ((await prisma.approvalRule.count({ where: { requestType: 'TRANSFER' } })) > 0) return;
  await prisma.approvalRule.create({
    data: {
      name: 'Account transfers',
      requestType: 'TRANSFER',
      minAmount: '0',
      maxAmount: null,
      levels: { create: [{ levelNo: 1, approverType: 'ROLE', roleId: director, label: 'Director' }] },
    },
  });
  console.log('✓ Approval rule for account transfers');
}

async function seedIncomeRule(prisma: PrismaClient, director: string): Promise<void> {
  if ((await prisma.approvalRule.count({ where: { requestType: 'INCOME' } })) > 0) return;
  await prisma.approvalRule.create({
    data: {
      name: 'Project income',
      requestType: 'INCOME',
      minAmount: '0',
      maxAmount: null,
      levels: { create: [{ levelNo: 1, approverType: 'ROLE', roleId: director, label: 'Director' }] },
    },
  });
  console.log('✓ Approval rule for project income');
}

async function seedApprovalMatrix(prisma: PrismaClient, roles: Map<string, string>): Promise<void> {
  const directorId = roles.get('Director');
  if ((await prisma.approvalRule.count()) > 0) {
    if (directorId) {
      await seedTransferRule(prisma, directorId);
      await seedIncomeRule(prisma, directorId);
    }
    return;
  }
  const director = roles.get('Director');
  const finance = roles.get('Finance');
  if (!director || !finance) return;
  await prisma.approvalRule.create({
    data: {
      name: 'Standard (up to LKR 50,000)',
      requestType: 'EXPENSE',
      minAmount: '0',
      maxAmount: '50000',
      levels: { create: [{ levelNo: 1, approverType: 'ROLE', roleId: director, label: 'Director' }] },
    },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'High value (over LKR 50,000)',
      requestType: 'EXPENSE',
      minAmount: '50000',
      maxAmount: null,
      levels: {
        create: [
          { levelNo: 1, approverType: 'ROLE', roleId: finance, label: 'Finance' },
          { levelNo: 2, approverType: 'ROLE', roleId: director, label: 'Director' },
        ],
      },
    },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'Office account top-ups',
      requestType: 'TOP_UP',
      minAmount: '0',
      maxAmount: null,
      levels: {
        create: [
          { levelNo: 1, approverType: 'ROLE', roleId: finance, label: 'Finance' },
          { levelNo: 2, approverType: 'ROLE', roleId: director, label: 'Director' },
        ],
      },
    },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'Adjustments (bank charges, interest)',
      requestType: 'ADJUSTMENT',
      minAmount: '0',
      maxAmount: null,
      levels: { create: [{ levelNo: 1, approverType: 'ROLE', roleId: director, label: 'Director' }] },
    },
  });
  console.log('✓ Sample approval matrix (4 rules)');
  await seedTransferRule(prisma, director);
  await seedIncomeRule(prisma, director);
}

async function seedSettings(prisma: PrismaClient): Promise<void> {
  const company = await prisma.setting.findUnique({ where: { key: 'company' } });
  if (!company) {
    await prisma.setting.create({
      data: {
        key: 'company',
        value: { name: 'CIMES (PVT) LTD', address: '', phone: '', email: '', logoUrl: '', defaultCurrency: 'LKR' },
      },
    });
  }
}

export async function seedExpenseData(prisma: PrismaClient, roles: Map<string, string>): Promise<void> {
  await seedSettings(prisma);
  await seedCategories(prisma);
  await seedReferenceFormat(prisma);
  await seedApprovalMatrix(prisma, roles);
}
