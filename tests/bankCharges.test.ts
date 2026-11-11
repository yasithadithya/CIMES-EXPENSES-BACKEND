import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import { adjustments, byCategory } from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, prisma, standardFixture } from './helpers';

type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & {
  office: { id: string };
  company: { id: string };
  dollars: { id: string };
  charges: { id: string };
};

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  await prisma.rolePermission.createMany({
    data: [
      { roleId: base.financeRole.id, permissionKey: 'account.manage' },
      { roleId: base.financeRole.id, permissionKey: 'account.view.all' },
    ],
  });
  // Automatic charges are booked under this category.
  const charges = await prisma.expenseCategory.create({
    data: { code: 'ADJ-CHG', name: 'Bank charges', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
  });
  await prisma.expenseCategory.create({
    data: { code: 'TRF', name: 'Account transfer', appliesTo: 'GENERAL', kind: 'TRANSFER' },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'Transfers',
      requestType: 'TRANSFER',
      minAmount: '0',
      levels: {
        create: [{ levelNo: 1, approverType: 'ROLE', roleId: base.directorRole.id, label: 'Director' }],
      },
    },
  });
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
    data: {
      type: 'COMPANY',
      name: 'Main',
      bankName: 'COM',
      accountNumber: '999',
      accountName: 'CIMES',
      openingBalance: '100000',
      transferCharge: '25',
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
  await prisma.bankAccountAssignment.create({ data: { accountId: office.id, userId: base.staff.id } });
  f = { ...base, office, company, dollars, charges };
});

const now = () => new Date().toISOString();
const balance = async (id: string) => (await accounts.list({})).find((a) => a.id === id)!.totals;

async function proof(uploaderId: string) {
  const file = await prisma.file.create({
    data: {
      key: `test/${randomUUID()}.pdf`,
      originalName: 'statement.pdf',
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

/** An approved expense raised by staff, paid from their office account or the company account. */
async function approvedExpense(amount: string, paymentSource: 'USER_ACCOUNT' | 'MAIN_ACCOUNT') {
  const e = await createExpense(await authFor(f.staff.id), {
    ...expenseInput(f.category.id, amount),
    paymentSource,
    submit: true,
  });
  return expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
}

describe('bank charge on a payment', () => {
  it('posts a linked money-out entry on the paying account, with its own reference number', async () => {
    const staff = await authFor(f.staff.id);
    const e = await approvedExpense('2500', 'USER_ACCOUNT');
    await recordPayment(staff, e.id, {
      version: e.version,
      paidAt: now(),
      slipOrTxnNo: 'TX1',
      amount: '2500',
      bankCharge: '30',
    });
    const paid = await expenses.getDetail(staff, e.id);
    expect(paid.status).toBe('PAID');
    expect(paid.bankCharges).toHaveLength(1);
    expect(paid.bankCharges[0]).toMatchObject({ amount: '30.00', currency: 'LKR' });
    expect(paid.bankCharges[0]!.referenceNo).toBeTruthy();
    expect(paid.bankCharges[0]!.referenceNo).not.toBe(paid.referenceNo);

    // The charge is an ordinary posted debit adjustment: no approval steps, linked to the payment.
    const charge = await expenses.getDetail(staff, paid.bankCharges[0]!.id);
    expect(charge).toMatchObject({
      requestType: 'ADJUSTMENT',
      adjustmentDirection: 'DEBIT',
      status: 'PAID',
      amount: '30.00',
      amountLkr: '30.00',
      description: `Bank charge for ${paid.referenceNo}`,
      steps: [],
      lineCount: 1,
    });
    expect(charge.category.code).toBe('ADJ-CHG');
    expect(charge.bankAccount?.id).toBe(f.office.id);
    expect(charge.parent).toEqual({ id: e.id, referenceNo: paid.referenceNo });
    expect(charge.can).toMatchObject({ edit: false, approve: false, pay: false });
    expect(charge.timeline.map((t) => t.action)).toEqual(['expense.bankCharge.posted']);

    // Balance, statement, spend and the Bank charges report all pick it up.
    expect(await balance(f.office.id)).toMatchObject({ balance: '7470.00', committed: '0.00' });
    const ledger = await accounts.detail(staff, f.office.id);
    expect(ledger.entries.map((x) => [x.requestType, x.debit, x.balance])).toEqual([
      ['EXPENSE', '2500.00', '7500.00'],
      ['ADJUSTMENT', '30.00', '7470.00'],
    ]);
    const report = await adjustments({ dateBasis: 'expenseDate', direction: 'DEBIT' });
    expect(report.rows.map((r) => [r.id, r.amount, r.accountType])).toEqual([[charge.id, '30.00', 'USER']]);
    expect(report.totals.debit).toBe('30.00');
    expect((await byCategory({ dateBasis: 'approvedAt' })).map((c) => [c.code, c.total])).toEqual([
      ['OFC', '2500.00'],
      ['ADJ-CHG', '30.00'],
    ]);
  });

  it('is in the paying account’s currency (USD account: USD at the payment rate)', async () => {
    const fin = await authFor(f.fin.id);
    const e = await approvedExpense('30000', 'MAIN_ACCOUNT');
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: now(),
      bankAccountId: f.dollars.id,
      slipOrTxnNo: 'FX1',
      amount: '30000',
      exchangeRate: '300',
      bankCharge: '5',
    });
    const paid = await expenses.getDetail(fin, e.id);
    expect(paid.bankCharges).toMatchObject([{ amount: '5.00', currency: 'USD' }]);
    const charge = await expenses.getDetail(fin, paid.bankCharges[0]!.id);
    expect(charge).toMatchObject({ currency: 'USD', exchangeRate: '300.0000', amountLkr: '1500.00' });
    expect(charge.bankAccount?.id).toBe(f.dollars.id);
    // USD 1,000 − 100 (LKR 30,000 at 300) − 5 charge.
    expect((await balance(f.dollars.id)).balance).toBe('895.00');
  });

  it('posts nothing when the box is not ticked', async () => {
    const fin = await authFor(f.fin.id);
    const e = await approvedExpense('1200', 'MAIN_ACCOUNT');
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: now(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'TX2',
      amount: '1200',
    });
    expect((await expenses.getDetail(fin, e.id)).bankCharges).toEqual([]);
    expect(await prisma.expense.count()).toBe(1);
    expect((await balance(f.company.id)).balance).toBe('98800.00');
    expect((await adjustments({ dateBasis: 'expenseDate', direction: 'DEBIT' })).rows).toEqual([]);
  });

  it('needs the Bank charges category; without it the payment is not recorded either', async () => {
    await prisma.expenseCategory.update({ where: { id: f.charges.id }, data: { isActive: false } });
    const fin = await authFor(f.fin.id);
    const e = await approvedExpense('1200', 'MAIN_ACCOUNT');
    await expect(
      recordPayment(fin, e.id, {
        version: e.version,
        paidAt: now(),
        bankAccountId: f.company.id,
        slipOrTxnNo: 'TX3',
        amount: '1200',
        bankCharge: '25',
      }),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
    expect((await expenses.getDetail(fin, e.id)).status).toBe('APPROVED');
    expect(await prisma.payment.count()).toBe(0);
  });

  it('the standard charge is kept per account and offered to the forms', async () => {
    const opts = await accounts.options();
    expect(opts.find((a) => a.id === f.company.id)?.transferCharge).toBe('25.00');
    expect(opts.find((a) => a.id === f.office.id)?.transferCharge).toBeNull();
    const office = await prisma.bankAccount.findUniqueOrThrow({ where: { id: f.office.id } });
    const updated = await accounts.update(
      f.office.id,
      {
        name: office.name,
        bankName: office.bankName,
        accountNumber: office.accountNumber,
        accountName: office.accountName,
        currency: 'LKR',
        openingBalance: '10000',
        openingDate: '2026-10-01',
        transferCharge: '30',
      },
      { actorId: f.fin.id },
    );
    expect(updated.transferCharge).toBe('30.00');
  });
});

describe('bank charge on a transfer', () => {
  const transfer = (amount: string, fileIds: string[], bankCharge: string | null) => ({
    requestType: 'TRANSFER' as const,
    bankAccountId: f.company.id,
    fromAccountId: null,
    scope: 'GENERAL' as const,
    expenseDate: '2026-10-20',
    amount,
    currency: 'LKR' as const,
    bankCharge,
    description: 'Return unused site money',
    fileIds,
    submit: true,
  });

  it('is taken from the sending account and posted when the transfer is approved', async () => {
    const staff = await authFor(f.staff.id);
    // LKR 10,000 available: 9,990 + 50 charge does not fit.
    await expect(createExpense(staff, transfer('9990', await proof(f.staff.id), '50'))).rejects.toMatchObject(
      { code: 'BUSINESS_RULE' },
    );

    let e = await createExpense(staff, transfer('4000', await proof(f.staff.id), '50'));
    expect(e).toMatchObject({ status: 'PENDING_APPROVAL', bankCharge: '50.00', bankCharges: [] });
    // Nothing is posted yet; the charge is committed together with the transfer.
    expect(await prisma.expense.count()).toBe(1);
    expect(await balance(f.office.id)).toMatchObject({
      balance: '10000.00',
      committed: '4050.00',
      available: '5950.00',
    });

    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e).toMatchObject({ status: 'PAID', bankCharge: null });
    expect(e.bankCharges).toMatchObject([{ amount: '50.00', currency: 'LKR' }]);
    expect(await balance(f.office.id)).toMatchObject({ balance: '5950.00', committed: '0.00' });
    expect((await balance(f.company.id)).balance).toBe('104000.00');

    const charge = await expenses.getDetail(staff, e.bankCharges[0]!.id);
    expect(charge).toMatchObject({
      requestType: 'ADJUSTMENT',
      adjustmentDirection: 'DEBIT',
      status: 'PAID',
      expenseDate: '2026-10-20',
      description: `Bank charge for ${e.referenceNo}`,
    });
    expect(charge.bankAccount?.id).toBe(f.office.id); // the sending account
    expect(charge.submittedBy.id).toBe(f.staff.id);
    expect(charge.parent).toEqual({ id: e.id, referenceNo: e.referenceNo });

    const ledger = await accounts.detail(staff, f.office.id);
    expect(ledger.entries.map((x) => [x.requestType, x.debit, x.balance])).toEqual([
      ['TRANSFER', '4000.00', '6000.00'],
      ['ADJUSTMENT', '50.00', '5950.00'],
    ]);
    expect(
      (await adjustments({ dateBasis: 'expenseDate', direction: 'DEBIT' })).rows.map((r) => r.id),
    ).toEqual([charge.id]);
  });

  it('posts nothing when the transfer has no charge', async () => {
    const staff = await authFor(f.staff.id);
    let e = await createExpense(staff, transfer('4000', await proof(f.staff.id), null));
    expect(e.bankCharge).toBeNull();
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e.bankCharges).toEqual([]);
    expect(await prisma.expense.count()).toBe(1);
    expect((await balance(f.office.id)).balance).toBe('6000.00');
  });
});
