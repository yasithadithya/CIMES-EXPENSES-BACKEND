import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import {
  accountBalances,
  byCategory,
  directorDashboard,
  paidRegister,
  unpaid,
  vatBills,
} from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, prisma, standardFixture } from './helpers';

/** An expense paid in parts, from different accounts (top-ups are always paid in full). */
type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & Record<'office' | 'mainA' | 'mainB' | 'dollars', { id: string }>;

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  await prisma.rolePermission.create({
    data: { roleId: base.financeRole.id, permissionKey: 'account.view.all' },
  });
  const account = (
    type: 'USER' | 'COMPANY',
    accountNumber: string,
    openingBalance: string,
    currency = 'LKR',
  ) =>
    prisma.bankAccount.create({
      data: {
        type,
        name: accountNumber,
        bankName: 'COM',
        accountNumber,
        accountName: 'CIMES',
        openingBalance,
        currency,
      },
    });
  const office = await account('USER', 'OFFICE', '10000');
  await prisma.bankAccountAssignment.create({ data: { accountId: office.id, userId: base.staff.id } });
  f = {
    ...base,
    office,
    mainA: await account('COMPANY', 'MAIN-A', '3000000'),
    mainB: await account('COMPANY', 'MAIN-B', '1000000'),
    dollars: await account('COMPANY', 'DOLLARS', '1000', 'USD'),
  };
});

type Detail = Awaited<ReturnType<typeof expenses.getDetail>>;
const totals = async (id: string) => (await accounts.list({})).find((a) => a.id === id)!.totals;
const detail = async (id: string) => expenses.getDetail(await authFor(f.fin.id), id);

async function approved(amount: string, over: Partial<Parameters<typeof createExpense>[1]> = {}) {
  let e: Detail = await createExpense(await authFor(f.staff.id), {
    ...expenseInput(f.category.id, amount),
    ...over,
    submit: true,
  });
  // Above 50,000 Finance approves before the Director.
  if (Number(e.amountLkr) >= 50000)
    e = await expenses.approvalAction(await authFor(f.fin.id), e.id, 'approve', e.version);
  return expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
}

/** Records a payment on the current version. */
async function pay(
  id: string,
  bankAccountId: string | null,
  amount: string,
  over: Partial<Parameters<typeof recordPayment>[2]> = {},
  userId = f.fin.id,
) {
  const { version } = await prisma.expense.findUniqueOrThrow({ where: { id } });
  await recordPayment(await authFor(userId), id, {
    version,
    paidAt: new Date().toISOString(),
    bankAccountId,
    slipOrTxnNo: 'TX',
    amount,
    ...over,
  });
  return detail(id);
}

describe('split payments', () => {
  it('pays 2.5M as 2M from one account and 500k from another', async () => {
    const e = await approved('2500000');
    const part = await pay(e.id, f.mainA.id, '2000000', { slipOrTxnNo: 'S1' });
    expect(part).toMatchObject({
      status: 'PARTIALLY_PAID',
      paidAt: null,
      paidAmount: '2000000.00',
      remainingAmount: '500000.00',
      can: { pay: true, cancel: false },
    });
    // The money is gone from the first account at once; nothing left the second yet.
    expect((await totals(f.mainA.id)).balance).toBe('1000000.00');
    expect((await totals(f.mainB.id)).balance).toBe('1000000.00');
    // Still in the queue, for the rest only.
    expect(await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true })).toMatchObject([
      { id: e.id, status: 'PARTIALLY_PAID', paidAmount: '2000000.00', remainingLkr: '500000.00' },
    ]);
    expect((await directorDashboard(await authFor(f.d1.id))).kpis).toMatchObject({
      paidThisMonth: { count: 1, total: '2000000.00' },
      awaitingPayment: { count: 1, total: '500000.00' },
      approvedThisMonth: { count: 1, total: '2500000.00' },
    });

    const paid = await pay(e.id, f.mainB.id, '500000', { slipOrTxnNo: 'S2' });
    expect(paid).toMatchObject({
      status: 'PAID',
      remainingAmount: '0.00',
      paymentSource: 'MAIN_ACCOUNT',
      can: { pay: false },
    });
    expect(paid.payments.map((p) => [p.bankAccount?.id, p.requestAmount, p.slipOrTxnNo])).toEqual([
      [f.mainA.id, '2000000.00', 'S1'],
      [f.mainB.id, '500000.00', 'S2'],
    ]);
    expect((await totals(f.mainA.id)).balance).toBe('1000000.00');
    expect((await totals(f.mainB.id)).balance).toBe('500000.00');
    expect(await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true })).toEqual([]);
    // Spend is counted once.
    expect((await byCategory({ dateBasis: 'approvedAt' })).map((c) => [c.count, c.total])).toEqual([
      [1, '2500000.00'],
    ]);
    expect(
      (await paidRegister({ dateBasis: 'paidAt' })).map((r) => [r.amount, r.partPayment]).sort(),
    ).toEqual([
      ['2000000.00', true],
      ['500000.00', true],
    ]);
    const report = await accountBalances({ dateBasis: 'paidAt' });
    expect(report.rows.map((r) => [r.account, r.kind, r.amount, r.slipOrTxnNo]).sort()).toEqual([
      ['MAIN-A (MAIN-A)', 'EXPENSE', '2000000.00', 'S1'],
      ['MAIN-B (MAIN-B)', 'EXPENSE', '500000.00', 'S2'],
    ]);
    const statement = await accounts.detail(await authFor(f.fin.id), f.mainB.id);
    expect(statement.entries).toMatchObject([
      { id: e.id, debit: '500000.00', balance: '500000.00', description: 'Test expense (part payment)' },
    ]);
  });

  it('refuses more than what is still to pay, zero, and stale versions', async () => {
    const e = await approved('1000');
    await expect(pay(e.id, f.mainA.id, '1000.01')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(pay(e.id, f.mainA.id, '0')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await pay(e.id, f.mainA.id, '600');
    await expect(pay(e.id, f.mainA.id, '400.01')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    // Two people recording the rest at the same time: the second one is refused.
    await expect(pay(e.id, f.mainB.id, '400', { version: e.version })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect((await pay(e.id, f.mainA.id, '400')).status).toBe('PAID');
    await expect(pay(e.id, f.mainA.id, '1')).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
    expect((await totals(f.mainA.id)).balance).toBe('2999000.00');
  });

  it('cannot be cancelled once a part is paid', async () => {
    const e = await approved('1000');
    const part = await pay(e.id, f.mainA.id, '600');
    await expect(
      expenses.cancelApproved(await authFor(f.d1.id), e.id, part.version, 'no longer needed'),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
  });

  it('staff pay a part from their office account and Finance pays the rest', async () => {
    const e = await approved('8000', { paymentSource: 'USER_ACCOUNT' });
    expect(await totals(f.office.id)).toMatchObject({ balance: '10000.00', committed: '8000.00' });
    const part = await pay(e.id, null, '5000', {}, f.staff.id);
    expect(part.status).toBe('PARTIALLY_PAID');
    // The rest stays committed on the office account until it is paid from somewhere.
    expect(await totals(f.office.id)).toMatchObject({
      balance: '5000.00',
      committed: '3000.00',
      available: '2000.00',
    });
    const staffView = await accounts.detail(await authFor(f.staff.id), f.office.id);
    expect(staffView.open).toMatchObject([{ id: e.id, status: 'PARTIALLY_PAID', amount: '3000.00' }]);

    const paid = await pay(e.id, f.mainA.id, '3000');
    // Booked on the account that paid most.
    expect(paid).toMatchObject({
      status: 'PAID',
      paymentSource: 'USER_ACCOUNT',
      bankAccount: { id: f.office.id },
    });
    expect(await totals(f.office.id)).toMatchObject({ balance: '5000.00', committed: '0.00' });
    expect((await totals(f.mainA.id)).balance).toBe('2997000.00');
  });

  it('counts earlier parts when checking the office balance, and shows them on its statement', async () => {
    const e = await approved('30000');
    await pay(e.id, f.office.id, '9000');
    // 1,000 left in the office account.
    await expect(pay(e.id, f.office.id, '1000.01')).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
    const paid = await pay(e.id, f.mainA.id, '21000');
    expect(paid).toMatchObject({ paymentSource: 'MAIN_ACCOUNT', bankAccount: null });
    expect((await totals(f.office.id)).balance).toBe('1000.00');
    const holder = await accounts.detail(await authFor(f.staff.id), f.office.id);
    expect(holder.entries.map((x) => [x.id, x.debit])).toEqual([[e.id, '9000.00']]);
  });

  it('a bank charge on each part goes to the account that paid that part', async () => {
    await prisma.expenseCategory.create({
      data: { code: 'ADJ-CHG', name: 'Bank charges', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
    });
    const e = await approved('1000');
    await pay(e.id, f.mainA.id, '600', { bankCharge: '25' });
    const paid = await pay(e.id, f.mainB.id, '400', { bankCharge: '30' });
    expect(paid.bankCharges.map((c) => c.amount)).toEqual(['25.00', '30.00']);
    expect((await totals(f.mainA.id)).balance).toBe('2999375.00');
    expect((await totals(f.mainB.id)).balance).toBe('999570.00');
  });

  it('VAT is on the whole bill, once, and reported when the bill is fully paid', async () => {
    const e = await approved('11800');
    const part = await pay(e.id, f.mainA.id, '1800', { isVat: true, slipOrTxnNo: 'A' });
    expect(part.payments[0]).toMatchObject({ isVat: true, vatAmount: '1800.00', vatAmountLkr: '1800.00' });
    expect((await vatBills({ dateBasis: 'paidAt' })).rows).toEqual([]);
    await expect(pay(e.id, f.mainB.id, '10000', { isVat: true })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await pay(e.id, f.mainB.id, '10000', { slipOrTxnNo: 'B' });
    const report = await vatBills({ dateBasis: 'paidAt' });
    expect(report.totals).toEqual({ count: 1, bills: '11800.00', vat: '1800.00', net: '10000.00' });
    expect(report.rows[0]).toMatchObject({ slipOrTxnNo: 'A, B', paidFrom: 'COM MAIN-A, COM MAIN-B' });
  });

  it('a USD expense paid from a USD and an LKR account takes each rate', async () => {
    const e = await approved('100', { currency: 'USD', exchangeRate: '300' });
    const part = await pay(e.id, f.dollars.id, '60', { exchangeRate: '310', isVat: true });
    // 60 at the actual rate, the other 40 still at the estimate.
    expect(part).toMatchObject({
      amountLkr: '30600.00',
      exchangeRate: '300.0000',
      remainingAmount: '40.00',
    });
    expect((await unpaid({ dateBasis: 'approvedAt' }))[0]).toMatchObject({ remainingLkr: '12000.00' });
    const paid = await pay(e.id, f.mainA.id, '40', { exchangeRate: '320' });
    expect(paid).toMatchObject({ status: 'PAID', amountLkr: '31400.00', exchangeRate: '314.0000' });
    expect(paid.lines.map((l) => l.amountLkr)).toEqual(['31400.00']);
    // 100 × 18/118 = 15.25; LKR 31,400 × 18/118 = 4,789.83.
    expect(paid.payments[0]).toMatchObject({ vatAmount: '15.25', vatAmountLkr: '4789.83' });
    expect((await totals(f.dollars.id)).balance).toBe('940.00');
    expect((await totals(f.mainA.id)).balance).toBe('2987200.00');
  });

  it('an LKR expense can be paid partly from the USD account', async () => {
    const e = await approved('45000');
    await pay(e.id, f.dollars.id, '30000', { exchangeRate: '300' });
    const paid = await pay(e.id, f.mainA.id, '15000');
    expect(paid).toMatchObject({ status: 'PAID', amountLkr: '45000.00', exchangeRate: null });
    expect((await totals(f.dollars.id)).balance).toBe('900.00');
    expect((await totals(f.mainA.id)).balance).toBe('2985000.00');
  });

  it('is paid on the latest payment date, whatever order the parts are recorded in', async () => {
    const e = await approved('1000');
    await pay(e.id, f.mainA.id, '600', { paidAt: '2026-10-20T12:00:00+05:30' });
    const paid = await pay(e.id, f.mainB.id, '400', { paidAt: '2026-10-18T12:00:00+05:30' });
    expect(paid.paidAt?.toISOString().slice(0, 10)).toBe('2026-10-20');
    const late = await paidRegister({ dateBasis: 'paidAt', from: '2026-10-19', to: '2026-10-31' });
    expect(late.map((r) => r.amount)).toEqual(['600.00']);
  });

  it('top-ups are still paid in full only', async () => {
    const category = await prisma.expenseCategory.create({
      data: { code: 'TUP', name: 'Top-up', appliesTo: 'GENERAL', kind: 'TOP_UP' },
    });
    const t = await prisma.expense.create({
      data: {
        requestType: 'TOP_UP',
        paymentSource: 'MAIN_ACCOUNT',
        bankAccountId: f.office.id,
        scope: 'GENERAL',
        categoryId: category.id,
        expenseDate: new Date(),
        amount: '5000',
        amountLkr: '5000',
        description: 'Top-up',
        payeeName: 'Office',
        status: 'APPROVED',
        approvedAt: new Date(),
        submittedById: f.staff.id,
      },
    });
    await expect(pay(t.id, f.mainA.id, '2000')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await pay(t.id, f.mainA.id, '5000')).status).toBe('PAID');
    expect((await totals(f.office.id)).balance).toBe('15000.00');
  });
});
