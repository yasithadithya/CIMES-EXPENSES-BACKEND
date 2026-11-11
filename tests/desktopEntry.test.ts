import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import { unpaid } from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, makeRole, makeUser, prisma, standardFixture } from './helpers';

/**
 * Desktop expense entry (expense.create.anyAccount) raises an expense without an account; Finance chooses
 * the paying account (office or company) when recording the payment. Finance may also pay an office-account
 * expense from a different account: the expense then moves to the account that paid it.
 */
type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & {
  officer: { id: string };
  office: { id: string };
  office2: { id: string };
  company: { id: string };
};

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  const officerRole = await makeRole('Expense Officer', ['expense.create.anyAccount', 'expense.view.own']);
  const officer = await makeUser([officerRole.id], 'officer');
  const office = await prisma.bankAccount.create({
    data: {
      type: 'USER',
      name: 'Staff office',
      bankName: 'BOC',
      accountNumber: '111',
      accountName: 'Staff',
      openingBalance: '10000',
    },
  });
  const office2 = await prisma.bankAccount.create({
    data: {
      type: 'USER',
      name: 'Site office',
      bankName: 'BOC',
      accountNumber: '222',
      accountName: 'Site',
      openingBalance: '3000',
    },
  });
  const company = await prisma.bankAccount.create({
    data: { type: 'COMPANY', name: 'Main', bankName: 'COM', accountNumber: '999', accountName: 'CIMES' },
  });
  await prisma.bankAccountAssignment.create({ data: { accountId: office.id, userId: base.staff.id } });
  f = { ...base, officer, office, office2, company };
});

const pay = (version: number, bankAccountId: string | null, amount: string, slip = 'TX') => ({
  version,
  paidAt: new Date().toISOString(),
  bankAccountId,
  slipOrTxnNo: slip,
  amount,
});

async function available(id: string) {
  const fin = await authFor(f.fin.id);
  return (await accounts.options('USER', fin)).find((a) => a.id === id)?.available;
}

describe('desktop expense entry', () => {
  it('is raised without an account and waits for Finance', async () => {
    const auth = await authFor(f.officer.id);
    let e = await createExpense(auth, {
      ...expenseInput(f.category.id, '2500'),
      paymentSource: null,
      // An account sent by an old client is ignored.
      bankAccountId: f.office.id,
      submit: true,
    });
    expect(e.paymentSource).toBe('MAIN_ACCOUNT');
    expect(e.bankAccount).toBeNull();
    expect(e.payFromAccount).toBeNull();
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect((await expenses.getDetail(auth, e.id)).can.pay).toBe(false);
    expect((await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true })).map((r) => r.id)).toContain(
      e.id,
    );

    // Finance pays it from an office account: it is booked on that account.
    await recordPayment(await authFor(f.fin.id), e.id, pay(e.version, f.office2.id, '2500'));
    const paid = await expenses.getDetail(await authFor(f.fin.id), e.id);
    expect(paid.paymentSource).toBe('USER_ACCOUNT');
    expect(paid.bankAccount?.id).toBe(f.office2.id);
    expect(paid.payment?.bankAccount?.id).toBe(f.office2.id);
    expect(await available(f.office2.id)).toBe('500.00');
  });

  it('the role cannot raise other request types; staff do not see other balances', async () => {
    const officer = await authFor(f.officer.id);
    expect(expenses.canRaise(officer, 'EXPENSE')).toBe(true);
    expect(expenses.canRaise(officer, 'TOP_UP')).toBe(false);
    expect((await accounts.options('USER', await authFor(f.staff.id)))[0]?.available).toBeNull();
  });
});

describe('paying from a different account', () => {
  async function approvedOfficeExpense(amount: string) {
    const staff = await authFor(f.staff.id);
    let e = await createExpense(staff, {
      ...expenseInput(f.category.id, amount),
      paymentSource: 'USER_ACCOUNT',
      submit: true,
    });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e.bankAccount?.id).toBe(f.office.id);
    return e;
  }

  it('office-account expenses are in the Finance queue', async () => {
    const e = await approvedOfficeExpense('1000');
    expect((await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true })).map((r) => r.id)).toContain(
      e.id,
    );
  });

  it('Finance moves it to another office account, checked against that balance', async () => {
    const e = await approvedOfficeExpense('4000');
    const fin = await authFor(f.fin.id);
    // Site office has 3,000 available.
    await expect(recordPayment(fin, e.id, pay(e.version, f.office2.id, '4000'))).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
    expect(await available(f.office.id)).toBe('6000.00'); // still reserved on the raising account

    await prisma.bankAccount.update({ where: { id: f.office2.id }, data: { openingBalance: '5000' } });
    await recordPayment(fin, e.id, pay(e.version, f.office2.id, '4000'));
    expect(await available(f.office.id)).toBe('10000.00');
    expect(await available(f.office2.id)).toBe('1000.00');
    const audit = await prisma.auditLog.findFirst({ where: { entityId: e.id, action: 'expense.paid' } });
    expect(audit?.before).toMatchObject({ bankAccountId: f.office.id, paymentSource: 'USER_ACCOUNT' });
  });

  it('Finance pays it from a company account instead', async () => {
    const e = await approvedOfficeExpense('2500');
    await recordPayment(await authFor(f.fin.id), e.id, pay(e.version, f.company.id, '2500'));
    const paid = await expenses.getDetail(await authFor(f.fin.id), e.id);
    expect(paid.paymentSource).toBe('MAIN_ACCOUNT');
    expect(paid.bankAccount).toBeNull();
    expect(paid.payment?.bankAccount?.id).toBe(f.company.id);
    expect(await available(f.office.id)).toBe('10000.00');
  });

  it('the submitter pays only from their own office account', async () => {
    const e = await approvedOfficeExpense('2500');
    const staff = await authFor(f.staff.id);
    await expect(recordPayment(staff, e.id, pay(e.version, f.office2.id, '2500'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await recordPayment(staff, e.id, pay(e.version, null, '2500'));
    expect(await available(f.office.id)).toBe('7500.00');
  });
});
