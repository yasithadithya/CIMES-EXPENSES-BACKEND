import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import { authFor, createExpense, expenseInput, makeRole, makeUser, prisma, standardFixture } from './helpers';

/** Desktop expense entry (expense.create.anyAccount): an expense paid from any bank account. */
type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & {
  officer: { id: string };
  office: { id: string };
  company: { id: string };
  company2: { id: string };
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
  const company = await prisma.bankAccount.create({
    data: { type: 'COMPANY', name: 'Main', bankName: 'COM', accountNumber: '999', accountName: 'CIMES' },
  });
  const company2 = await prisma.bankAccount.create({
    data: { type: 'COMPANY', name: 'Second', bankName: 'HNB', accountNumber: '888', accountName: 'CIMES' },
  });
  await prisma.bankAccountAssignment.create({ data: { accountId: office.id, userId: base.staff.id } });
  f = { ...base, officer, office, company, company2 };
});

describe('desktop expense entry', () => {
  it("pays from someone else's office account, checked against its balance", async () => {
    const auth = await authFor(f.officer.id);
    await expect(
      createExpense(auth, {
        ...expenseInput(f.category.id, '12000'),
        bankAccountId: f.office.id,
        submit: true,
      }),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE' });

    let e = await createExpense(auth, {
      ...expenseInput(f.category.id, '2500'),
      paymentSource: null,
      bankAccountId: f.office.id,
      submit: true,
    });
    expect(e.paymentSource).toBe('USER_ACCOUNT');
    expect(e.bankAccount?.id).toBe(f.office.id);
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    // The person who raised it records the payment.
    expect(e.can.pay).toBe(false); // seen by the director
    expect((await expenses.getDetail(auth, e.id)).can.pay).toBe(true);
    await recordPayment(auth, e.id, {
      version: e.version,
      paidAt: new Date().toISOString(),
      slipOrTxnNo: 'TX1',
      amount: '2500',
    });
    const [office] = (await accounts.options('USER', auth)).filter((a) => a.id === f.office.id);
    expect(office?.available).toBe('7500.00');
  });

  it('pays from the chosen company account', async () => {
    const auth = await authFor(f.officer.id);
    let e = await createExpense(auth, {
      ...expenseInput(f.category.id, '5000'),
      paymentSource: null,
      bankAccountId: f.company2.id,
      submit: true,
    });
    expect(e.paymentSource).toBe('MAIN_ACCOUNT');
    expect(e.bankAccount).toBeNull();
    expect(e.payFromAccount?.id).toBe(f.company2.id);
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    // Finance's choice is overridden by the account named on the expense.
    await recordPayment(await authFor(f.fin.id), e.id, {
      version: e.version,
      paidAt: new Date().toISOString(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'TX2',
      amount: '5000',
    });
    const paid = await expenses.getDetail(await authFor(f.fin.id), e.id);
    expect(paid.payment?.bankAccount?.id).toBe(f.company2.id);
  });

  it('is not available to staff, and the role cannot raise other request types', async () => {
    const staff = await authFor(f.staff.id);
    await expect(
      createExpense(staff, {
        ...expenseInput(f.category.id, '100'),
        bankAccountId: f.company2.id,
        submit: false,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const officer = await authFor(f.officer.id);
    expect(expenses.canRaise(officer, 'EXPENSE')).toBe(true);
    expect(expenses.canRaise(officer, 'TOP_UP')).toBe(false);
    // Staff do not see other office accounts' balances.
    expect((await accounts.options('USER', staff))[0]?.available).toBeNull();
  });
});
