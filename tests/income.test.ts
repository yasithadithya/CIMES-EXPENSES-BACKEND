import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import {
  accountBalances,
  byCategory,
  byProject,
  income,
  projectSummary,
} from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, prisma, standardFixture } from './helpers';

type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & {
  company: { id: string };
  dollars: { id: string };
  p1: { id: string };
  p2: { id: string };
  invoice: { id: string };
  materials: { id: string };
};

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  // Finance manages accounts and records income; income goes to the Director.
  await prisma.rolePermission.createMany({
    data: [
      { roleId: base.financeRole.id, permissionKey: 'account.manage' },
      { roleId: base.financeRole.id, permissionKey: 'account.view.all' },
    ],
  });
  const invoice = await prisma.expenseCategory.create({
    data: { code: 'INC-INV', name: 'Invoice payment', appliesTo: 'PROJECT', kind: 'INCOME' },
  });
  const materials = await prisma.expenseCategory.create({
    data: { code: 'MAT', name: 'Materials', appliesTo: 'PROJECT' },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'Project income',
      requestType: 'INCOME',
      minAmount: '0',
      levels: {
        create: [{ levelNo: 1, approverType: 'ROLE', roleId: base.directorRole.id, label: 'Director' }],
      },
    },
  });
  const p1 = await prisma.project.create({
    data: { code: 'P001', name: 'MV Alpha refit', client: 'Ocean Lines' },
  });
  const p2 = await prisma.project.create({ data: { code: 'P002', name: 'MV Beta survey' } });
  const company = await prisma.bankAccount.create({
    data: {
      type: 'COMPANY',
      name: 'Main',
      bankName: 'COM',
      accountNumber: '999',
      accountName: 'CIMES',
      openingBalance: '100000',
    },
  });
  const dollars = await prisma.bankAccount.create({
    data: {
      type: 'COMPANY',
      name: 'USD',
      bankName: 'COM',
      accountNumber: 'USD-1',
      accountName: 'CIMES',
      currency: 'USD',
      openingBalance: '1000',
    },
  });
  f = { ...base, company, dollars, p1, p2, invoice, materials };
});

async function proof(uploaderId: string) {
  const file = await prisma.file.create({
    data: {
      key: `test/${randomUUID()}.pdf`,
      originalName: 'bank-advice.pdf',
      mimeType: 'application/pdf',
      size: 1,
      kind: 'RECEIPT',
      ownerType: 'EXPENSE',
      uploadedById: uploaderId,
      status: 'READY',
    },
  });
  return [file.id];
}

const incomeInput = (
  amount: string,
  fileIds: string[],
  extra: {
    bankAccountId?: string | null;
    projectId?: string;
    currency?: 'LKR' | 'USD';
    exchangeRate?: string | null;
    payeeName?: string;
  } = {},
) => ({
  requestType: 'INCOME' as const,
  bankAccountId: extra.bankAccountId === undefined ? f.company.id : extra.bankAccountId,
  scope: 'PROJECT' as const,
  projectId: extra.projectId ?? f.p1.id,
  categoryId: f.invoice.id,
  expenseDate: '2026-10-20',
  amount,
  currency: extra.currency ?? ('LKR' as const),
  exchangeRate: extra.exchangeRate ?? null,
  payeeName: extra.payeeName,
  description: 'Invoice 114 settled',
  fileIds,
  submit: true,
});

const balance = async (id: string) => (await accounts.list({})).find((a) => a.id === id)!.totals;

describe('project income', () => {
  it('Finance records it, the Director approves, and it is added to the account', async () => {
    const fin = await authFor(f.fin.id);
    // Proof (bank advice) is required, like adjustments and transfers.
    await expect(createExpense(fin, incomeInput('250000', []))).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
    let e = await createExpense(fin, incomeInput('250000', await proof(f.fin.id)));
    expect(e).toMatchObject({
      requestType: 'INCOME',
      status: 'PENDING_APPROVAL',
      scope: 'PROJECT',
      amount: '250000.00',
      amountLkr: '250000.00',
      payeeName: 'Ocean Lines', // received from: the project's client by default
      lineCount: 1,
    });
    expect(e.bankAccount?.id).toBe(f.company.id);
    expect(e.project?.code).toBe('P001');
    expect(e.steps.map((s) => s.label)).toEqual(['Director']);
    // Not in the balance yet: shown as money expected in.
    expect(await balance(f.company.id)).toMatchObject({ balance: '100000.00', incoming: '250000.00' });

    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e).toMatchObject({ status: 'PAID' });
    expect(e.referenceNo).toBeTruthy();
    expect(e.can.pay).toBe(false);
    expect(await balance(f.company.id)).toMatchObject({
      balance: '350000.00',
      incoming: '0.00',
      committed: '0.00',
    });
    const ledger = await accounts.detail(fin, f.company.id);
    expect(ledger.entries.map((x) => [x.requestType, x.debit, x.credit, x.balance])).toEqual([
      ['INCOME', null, '250000.00', '350000.00'],
    ]);
    // Posted on approval: there is no payment to record.
    await expect(
      recordPayment(fin, e.id, {
        version: e.version,
        paidAt: new Date().toISOString(),
        bankAccountId: f.company.id,
        slipOrTxnNo: 'X',
        amount: '250000',
      }),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
  });

  it('only account.manage (Finance) can record income; a project and an account are required', async () => {
    await expect(
      createExpense(await authFor(f.staff.id), incomeInput('1000', await proof(f.staff.id))),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const fin = await authFor(f.fin.id);
    await expect(
      createExpense(fin, { ...incomeInput('1000', await proof(f.fin.id)), projectId: null }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      createExpense(fin, incomeInput('1000', await proof(f.fin.id), { bankAccountId: null })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    // An expense category cannot be used for income.
    await expect(
      createExpense(fin, { ...incomeInput('1000', await proof(f.fin.id)), categoryId: f.materials.id }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await prisma.expense.count()).toBe(0);
  });

  it('income into a USD account is in USD with a rate', async () => {
    const fin = await authFor(f.fin.id);
    const usd = { bankAccountId: f.dollars.id, payeeName: 'Blue Star Shipping' };
    await expect(createExpense(fin, incomeInput('500', await proof(f.fin.id), usd))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', // LKR into a USD account
    });
    await expect(
      createExpense(fin, incomeInput('500', await proof(f.fin.id), { ...usd, currency: 'USD' })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' }); // no rate
    let e = await createExpense(
      fin,
      incomeInput('500', await proof(f.fin.id), { ...usd, currency: 'USD', exchangeRate: '300' }),
    );
    expect(e).toMatchObject({
      currency: 'USD',
      amount: '500.00',
      exchangeRate: '300.0000',
      amountLkr: '150000.00',
      payeeName: 'Blue Star Shipping',
    });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect((await balance(f.dollars.id)).balance).toBe('1500.00');
    expect((await balance(f.company.id)).balance).toBe('100000.00');

    const m = await accountBalances({ dateBasis: 'paidAt' });
    expect(m.rows.map((r) => [r.accountId, r.kind, r.direction, r.amount, r.project])).toEqual([
      [f.dollars.id, 'INCOME', 'IN', '500.00', 'P001'],
    ]);
    expect(m.accounts.find((a) => a.accountId === f.dollars.id)).toMatchObject({
      moneyIn: '500.00',
      closing: '1500.00',
    });
    const report = await income({ dateBasis: 'expenseDate' });
    expect(report.totals).toEqual({ count: 1, total: '150000.00' });
    expect(report.rows[0]).toMatchObject({
      project: 'P001',
      receivedFrom: 'Blue Star Shipping',
      category: 'Invoice payment',
      amount: '500.00',
      currency: 'USD',
      amountLkr: '150000.00',
    });
  });

  it('is never spend, and the project summary shows income, spend and net', async () => {
    const fin = await authFor(f.fin.id);
    const director = await authFor(f.d1.id);
    const approve = async (e: { id: string; version: number }) =>
      expenses.approvalAction(director, e.id, 'approve', e.version);
    await approve(await createExpense(fin, incomeInput('250000', await proof(f.fin.id))));
    await approve(
      await createExpense(fin, incomeInput('40000', await proof(f.fin.id), { projectId: f.p2.id })),
    );
    // Still waiting for approval: not income yet.
    await createExpense(fin, incomeInput('99999', await proof(f.fin.id)));

    const all = { dateBasis: 'expenseDate' as const };
    expect(await byCategory(all)).toEqual([]);
    expect(await byProject(all)).toEqual([]);

    // Spend: one expense split over both projects.
    await approve(
      await createExpense(await authFor(f.staff.id), {
        ...expenseInput(f.materials.id, '45000'),
        scope: 'PROJECT' as const,
        lines: [
          { projectId: f.p1.id, categoryId: f.materials.id, amount: '30000' },
          { projectId: f.p2.id, categoryId: f.materials.id, amount: '15000' },
        ],
        submit: true,
      }),
    );
    expect((await byProject(all)).map((p) => [p.code, p.total])).toEqual([
      ['P001', '30000.00'],
      ['P002', '15000.00'],
    ]);

    const summary = await projectSummary(all);
    expect(summary.rows.map((r) => [r.code, r.income, r.spend, r.net])).toEqual([
      ['P001', '250000.00', '30000.00', '220000.00'],
      ['P002', '40000.00', '15000.00', '25000.00'],
    ]);
    expect(summary.totals).toEqual({ income: '290000.00', spend: '45000.00', net: '245000.00' });
    expect((await projectSummary({ ...all, projectId: f.p2.id })).rows.map((r) => r.code)).toEqual(['P002']);

    const report = await income(all);
    expect(report.totals).toEqual({ count: 2, total: '290000.00' });
    expect((await income({ ...all, projectId: f.p2.id })).rows.map((r) => r.amountLkr)).toEqual(['40000.00']);
  });
});
