import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import { byCategory, vatBills } from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, prisma, standardFixture } from './helpers';

type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & { company: { id: string }; dollars: { id: string } };

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  await prisma.rolePermission.create({
    data: { roleId: base.financeRole.id, permissionKey: 'account.view.all' },
  });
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
  f = { ...base, company, dollars };
});

const now = () => new Date().toISOString();
const balance = async (id: string) => (await accounts.list({})).find((a) => a.id === id)!.totals;

async function approvedExpense(amount: string) {
  const e = await createExpense(await authFor(f.staff.id), {
    ...expenseInput(f.category.id, amount),
    paymentSource: 'MAIN_ACCOUNT',
    submit: true,
  });
  return expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
}

describe('VAT bills', () => {
  it('keeps the VAT inside the bill (118 = 100 + 18) with the payment, without changing balances or spend', async () => {
    const fin = await authFor(f.fin.id);
    const e = await approvedExpense('11800');
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: now(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'VAT1',
      amount: '11800',
      isVat: true,
    });
    const paid = await expenses.getDetail(fin, e.id);
    expect(paid.payment).toMatchObject({ isVat: true, vatAmount: '1800.00', vatAmountLkr: '1800.00' });
    // VAT is part of the bill: no extra money out, spend is the bill.
    expect((await balance(f.company.id)).balance).toBe('88200.00');
    expect((await byCategory({ dateBasis: 'approvedAt' })).map((c) => c.total)).toEqual(['11800.00']);

    const report = await vatBills({ dateBasis: 'paidAt' });
    expect(report.totals).toEqual({ count: 1, bills: '11800.00', vat: '1800.00', net: '10000.00' });
    expect(report.rows).toMatchObject([
      { id: e.id, amount: '11800.00', vatAmount: '1800.00', vatAmountLkr: '1800.00', slipOrTxnNo: 'VAT1' },
    ]);
  });

  it('leaves unticked payments out of the VAT report', async () => {
    const fin = await authFor(f.fin.id);
    const e = await approvedExpense('5000');
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: now(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'NOVAT',
      amount: '5000',
    });
    expect((await expenses.getDetail(fin, e.id)).payment).toMatchObject({
      isVat: false,
      vatAmount: null,
      vatAmountLkr: null,
    });
    expect((await vatBills({ dateBasis: 'paidAt' })).totals).toEqual({
      count: 0,
      bills: '0.00',
      vat: '0.00',
      net: '0.00',
    });
  });

  it('works out the LKR VAT at the payment rate for a USD bill', async () => {
    const fin = await authFor(f.fin.id);
    const e = await createExpense(await authFor(f.staff.id), {
      ...expenseInput(f.category.id, '100'),
      currency: 'USD',
      exchangeRate: '290',
      paymentSource: 'MAIN_ACCOUNT',
      submit: true,
    });
    const approved = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    await recordPayment(fin, e.id, {
      version: approved.version,
      paidAt: now(),
      bankAccountId: f.dollars.id,
      slipOrTxnNo: 'VATUSD',
      amount: '100',
      exchangeRate: '300',
      isVat: true,
    });
    // 100 × 18/118 = 15.25; LKR 30,000 × 18/118 = 4,576.27.
    expect((await expenses.getDetail(fin, e.id)).payment).toMatchObject({
      vatAmount: '15.25',
      vatAmountLkr: '4576.27',
    });
    expect((await vatBills({ dateBasis: 'paidAt' })).totals).toMatchObject({
      bills: '30000.00',
      vat: '4576.27',
    });
  });
});
