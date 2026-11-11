import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as accounts from '../src/modules/expense/accounts/service';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import {
  accountBalances,
  adjustments,
  byCategory,
  paidRegister,
  unpaid,
} from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, makeRole, makeUser, prisma, standardFixture } from './helpers';

type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & {
  office: { id: string };
  company: { id: string };
  bankCharges: { id: string };
  interest: { id: string };
};

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  // Finance also manages accounts; top-ups go Finance → Director, adjustments → Director.
  await prisma.rolePermission.createMany({
    data: [
      { roleId: base.financeRole.id, permissionKey: 'account.manage' },
      { roleId: base.financeRole.id, permissionKey: 'account.view.all' },
    ],
  });
  const topUpCat = await prisma.expenseCategory.create({
    data: { code: 'TOPUP', name: 'Account top-up', appliesTo: 'GENERAL', kind: 'TOP_UP' },
  });
  const bankCharges = await prisma.expenseCategory.create({
    data: { code: 'BANK-CHG', name: 'Bank charges', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
  });
  const interest = await prisma.expenseCategory.create({
    data: { code: 'INTEREST', name: 'Interest', appliesTo: 'GENERAL', kind: 'ADJUSTMENT' },
  });
  void topUpCat;
  await prisma.approvalRule.create({
    data: {
      name: 'Top-ups',
      requestType: 'TOP_UP',
      minAmount: '0',
      levels: {
        create: [
          { levelNo: 1, approverType: 'ROLE', roleId: base.financeRole.id, label: 'Finance' },
          { levelNo: 2, approverType: 'ROLE', roleId: base.directorRole.id, label: 'Director' },
        ],
      },
    },
  });
  await prisma.approvalRule.create({
    data: {
      name: 'Adjustments',
      requestType: 'ADJUSTMENT',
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
    data: { type: 'COMPANY', name: 'Main', bankName: 'COM', accountNumber: '999', accountName: 'CIMES' },
  });
  await prisma.bankAccountAssignment.create({ data: { accountId: office.id, userId: base.staff.id } });
  f = { ...base, office, company, bankCharges, interest };
});

const own = (amount: string) => ({
  ...expenseInput(f.category.id, amount),
  paymentSource: 'USER_ACCOUNT' as const,
});

async function totals() {
  return (await accounts.mine(f.staff.id))!.totals;
}

async function proofFile(uploaderId: string) {
  return prisma.file.create({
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
}

describe('office-account expenses', () => {
  it('blocks an expense above the available balance, even as a draft', async () => {
    const auth = await authFor(f.staff.id);
    await expect(createExpense(auth, { ...own('10000.01'), submit: false })).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
    await expect(createExpense(auth, { ...own('10000.01'), submit: true })).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
    expect(await prisma.expense.count()).toBe(0);
  });

  it('counts pending expenses against the available balance', async () => {
    const auth = await authFor(f.staff.id);
    const first = await createExpense(auth, { ...own('6000'), submit: true });
    expect(first.bankAccount?.id).toBe(f.office.id);
    expect(await totals()).toMatchObject({ balance: '10000.00', committed: '6000.00', available: '4000.00' });
    await expect(createExpense(auth, { ...own('4500'), submit: true })).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
    await createExpense(auth, { ...own('4000'), submit: true });
  });

  it('is paid by the submitter (Finance sees it too) and reduces the balance when paid', async () => {
    const auth = await authFor(f.staff.id);
    let e = await createExpense(auth, { ...own('2500'), submit: true });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e.status).toBe('APPROVED');
    expect(e.can.pay).toBe(false); // the director cannot pay it
    expect((await expenses.getDetail(auth, e.id)).can.pay).toBe(true);
    // Finance can also pay it, from any account.
    expect(
      (await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true })).map((r) => r.id),
    ).toContain(e.id);
    await recordPayment(auth, e.id, {
      version: e.version,
      paidAt: new Date().toISOString(),
      slipOrTxnNo: 'TX1',
      amount: '2500',
    });
    const paid = await expenses.getDetail(auth, e.id);
    expect(paid.status).toBe('PAID');
    expect(paid.payment?.bankAccount?.id).toBe(f.office.id);
    expect(await totals()).toMatchObject({ balance: '7500.00', committed: '0.00', available: '7500.00' });
  });

  it('a user without an office account cannot choose it', async () => {
    const other = await makeUser([f.staffRole.id], 'noacct');
    await expect(
      createExpense(await authFor(other.id), { ...own('10'), submit: false }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('top-ups', () => {
  const topUp = (amount: string, bankAccountId?: string) => ({
    requestType: 'TOP_UP' as const,
    bankAccountId: bankAccountId ?? null,
    scope: 'GENERAL' as const,
    expenseDate: '2026-10-15',
    amount,
    currency: 'LKR' as const,
    description: 'Top-up for site work',
    fileIds: [],
    submit: true,
  });

  it('raised by Finance goes straight to the Director, then Finance transfers it', async () => {
    const fin = await authFor(f.fin.id);
    let e = await createExpense(fin, topUp('5000', f.office.id));
    expect(e.currentLevel).toBe(2);
    expect(e.steps.map((s) => [s.levelNo, s.status])).toEqual([
      [1, 'APPROVED'],
      [2, 'PENDING'],
    ]);
    expect(await totals()).toMatchObject({ incoming: '5000.00', balance: '10000.00' });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e.status).toBe('APPROVED');
    expect((await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true })).map((r) => r.id)).toContain(
      e.id,
    );
    await expect(
      recordPayment(fin, e.id, {
        version: e.version,
        paidAt: new Date().toISOString(),
        slipOrTxnNo: 'TX2',
        amount: '5000',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: new Date().toISOString(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'TX2',
      amount: '5000',
    });
    expect(await totals()).toMatchObject({ balance: '15000.00', incoming: '0.00' });
  });

  it('raised by the user starts at the Finance level', async () => {
    const e = await createExpense(await authFor(f.staff.id), topUp('3000'));
    expect(e.currentLevel).toBe(1);
    expect(e.bankAccount?.id).toBe(f.office.id);
  });

  it('a user cannot top up somebody else’s account', async () => {
    const otherRole = await makeRole('Other', ['expense.create']);
    const other = await makeUser([otherRole.id], 'other');
    await expect(createExpense(await authFor(other.id), topUp('100', f.office.id))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('top-ups are not counted as company spend', async () => {
    const fin = await authFor(f.fin.id);
    const e = await createExpense(fin, topUp('5000', f.office.id));
    await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    const report = await byCategory({ dateBasis: 'expenseDate' });
    expect(report).toEqual([]);
  });

  it('paid top-ups move money from the company account to the office account', async () => {
    await prisma.bankAccount.update({ where: { id: f.company.id }, data: { openingBalance: '100000' } });
    const fin = await authFor(f.fin.id);
    let e = await createExpense(fin, topUp('5000', f.office.id));
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    // Approved but not yet paid: nothing has left the account.
    expect((await accountBalances({ dateBasis: 'paidAt', accountType: 'COMPANY' })).totals.moneyOut).toBe(
      '0.00',
    );
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: new Date().toISOString(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'TX3',
      amount: '5000',
    });

    // An office-account expense is not company-account money.
    const staff = await authFor(f.staff.id);
    let own1 = await createExpense(staff, { ...own('700'), submit: true });
    own1 = await expenses.approvalAction(await authFor(f.d1.id), own1.id, 'approve', own1.version);
    await recordPayment(staff, own1.id, {
      version: own1.version,
      paidAt: new Date().toISOString(),
      slipOrTxnNo: 'TX4',
      amount: '700',
    });

    // A company-account expense paid by Finance.
    let main = await createExpense(staff, {
      ...expenseInput(f.category.id, '1200'),
      paymentSource: 'MAIN_ACCOUNT' as const,
      submit: true,
    });
    main = await expenses.approvalAction(await authFor(f.d1.id), main.id, 'approve', main.version);
    await recordPayment(fin, main.id, {
      version: main.version,
      paidAt: new Date().toISOString(),
      bankAccountId: f.company.id,
      slipOrTxnNo: 'TX5',
      amount: '1200',
    });

    const list = await accounts.list({});
    const bal = (id: string) => list.find((a) => a.id === id)!.totals.balance;
    expect(bal(f.company.id)).toBe('93800.00');
    expect(bal(f.office.id)).toBe('14300.00');
    const ledger = await accounts.detail(fin, f.company.id);
    expect(ledger.entries.map((x) => [x.debit, x.credit, x.balance])).toEqual([
      ['5000.00', null, '95000.00'],
      ['1200.00', null, '93800.00'],
    ]);

    const m = await accountBalances({ dateBasis: 'paidAt' });
    expect(m.accounts.map((a) => [a.accountId, a.opening, a.moneyIn, a.moneyOut, a.closing])).toEqual([
      [f.office.id, '10000.00', '5000.00', '700.00', '14300.00'],
      [f.company.id, '100000.00', '0.00', '6200.00', '93800.00'],
    ]);
    const companyRows = m.rows.filter((r) => r.accountId === f.company.id).map((r) => [r.kind, r.amount]);
    expect(companyRows.sort()).toEqual([
      ['EXPENSE', '1200.00'],
      ['TOP_UP_OUT', '5000.00'],
    ]);
    // A period starting tomorrow carries everything into the opening balance.
    const tomorrow = new Date(Date.now() + 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);
    expect((await accountBalances({ dateBasis: 'paidAt', from: tomorrow })).totals).toMatchObject({
      opening: '108100.00',
      moneyIn: '0.00',
      closing: '108100.00',
    });
    // The account filter matches the account the money was paid from, not only the request's own account.
    expect(
      (await paidRegister({ dateBasis: 'paidAt', bankAccountId: f.company.id })).map((r) => r.id),
    ).toEqual([e.id]);
  });
});

describe('adjustments', () => {
  const adjustment = (
    direction: 'DEBIT' | 'CREDIT',
    categoryId: string,
    fileIds: string[],
    bankAccountId?: string,
  ) => ({
    requestType: 'ADJUSTMENT' as const,
    adjustmentDirection: direction,
    categoryId,
    bankAccountId: bankAccountId ?? null,
    scope: 'GENERAL' as const,
    expenseDate: '2026-10-15',
    amount: '150',
    currency: 'LKR' as 'LKR' | 'USD',
    exchangeRate: null as string | null,
    description: 'From the October statement',
    fileIds,
    submit: true,
  });

  it('need proof before submitting', async () => {
    await expect(
      createExpense(await authFor(f.staff.id), adjustment('DEBIT', f.bankCharges.id, [])),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
  });

  it('are posted to the account when the Director approves (debit and credit)', async () => {
    const staff = await authFor(f.staff.id);
    let charge = await createExpense(
      staff,
      adjustment('DEBIT', f.bankCharges.id, [(await proofFile(f.staff.id)).id]),
    );
    expect(await totals()).toMatchObject({ committed: '150.00', available: '9850.00' });
    charge = await expenses.approvalAction(await authFor(f.d1.id), charge.id, 'approve', charge.version);
    expect(charge.status).toBe('PAID');
    expect(charge.can.pay).toBe(false);

    const credit = await createExpense(
      staff,
      adjustment('CREDIT', f.interest.id, [(await proofFile(f.staff.id)).id]),
    );
    await expenses.approvalAction(await authFor(f.d1.id), credit.id, 'approve', credit.version);
    expect(await totals()).toMatchObject({ balance: '10000.00', committed: '0.00' });

    // Money in (interest) has its own report and never counts as spend, even when filtering by adjustments.
    const moneyIn = await adjustments({ dateBasis: 'expenseDate', direction: 'CREDIT' });
    expect(moneyIn.rows.map((r) => [r.id, r.direction, r.accountType])).toEqual([
      [credit.id, 'CREDIT', 'USER'],
    ]);
    expect(moneyIn.totals).toMatchObject({ credit: '150.00', debit: '0.00' });
    expect((await adjustments({ dateBasis: 'expenseDate', accountType: 'COMPANY' })).rows).toEqual([]);
    expect(
      (await byCategory({ dateBasis: 'expenseDate', requestType: 'ADJUSTMENT' })).map((c) => [
        c.code,
        c.total,
      ]),
    ).toEqual([['BANK-CHG', '150.00']]);

    const ledger = await accounts.detail(staff, f.office.id);
    expect(ledger.entries.map((x) => [x.debit, x.credit, x.balance])).toEqual([
      ['150.00', null, '9850.00'],
      [null, '150.00', '10000.00'],
    ]);
  });

  it('only Finance may adjust a company account; bank charges count as spend', async () => {
    await expect(
      createExpense(
        await authFor(f.staff.id),
        adjustment('DEBIT', f.bankCharges.id, [(await proofFile(f.staff.id)).id], f.company.id),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const fin = await authFor(f.fin.id);
    let e = await createExpense(
      fin,
      adjustment('DEBIT', f.bankCharges.id, [(await proofFile(f.fin.id)).id], f.company.id),
    );
    expect(e.paymentSource).toBe('MAIN_ACCOUNT');
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    const report = await byCategory({ dateBasis: 'expenseDate' });
    expect(report.map((c) => [c.code, c.total])).toEqual([['BANK-CHG', '150.00']]);
  });
});

describe('USD company accounts and conversion rates', () => {
  const now = () => new Date().toISOString();
  async function usdAccount(openingBalance = '1000') {
    return prisma.bankAccount.create({
      data: {
        type: 'COMPANY',
        name: 'USD',
        bankName: 'COM',
        accountNumber: 'USD-1',
        accountName: 'CIMES',
        currency: 'USD',
        openingBalance,
      },
    });
  }
  const usd = (amount: string, rate: string | null) => ({
    ...expenseInput(f.category.id, amount),
    currency: 'USD' as const,
    exchangeRate: rate,
  });

  it('office accounts cannot be USD, and the currency is fixed once an account is used', async () => {
    const base = {
      name: 'X',
      bankName: 'B',
      accountNumber: 'X-1',
      accountName: 'X',
      openingBalance: '0',
      openingDate: '2026-10-01',
      currency: 'USD' as const,
    };
    await expect(accounts.create({ ...base, type: 'USER' }, { actorId: f.fin.id })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    const created = await accounts.create({ ...base, type: 'COMPANY' }, { actorId: f.fin.id });
    expect(created).toMatchObject({ currency: 'USD', inUse: false });

    const office = await prisma.bankAccount.findUniqueOrThrow({ where: { id: f.office.id } });
    const input = {
      ...office,
      branch: null,
      notes: null,
      transferCharge: null,
      openingBalance: '10000',
      openingDate: '2026-10-01',
      currency: 'LKR' as const,
    };
    await createExpense(await authFor(f.staff.id), { ...own('10'), submit: false });
    await expect(
      accounts.update(
        f.company.id,
        { ...input, accountNumber: '999', currency: 'USD' },
        { actorId: f.fin.id },
      ),
    ).resolves.toMatchObject({ currency: 'USD' });
    await expect(
      accounts.update(f.office.id, { ...input, currency: 'USD' }, { actorId: f.fin.id }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('a USD expense needs a rate; approval bands and the office balance use its LKR value', async () => {
    const staff = await authFor(f.staff.id);
    await expect(
      createExpense(staff, { ...usd('20', null), paymentSource: 'USER_ACCOUNT' as const, submit: false }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    // USD 20 × 300 = LKR 6,000 from a LKR 10,000 office account.
    let e = await createExpense(staff, {
      ...usd('20', '300'),
      paymentSource: 'USER_ACCOUNT' as const,
      submit: true,
    });
    expect(e).toMatchObject({
      currency: 'USD',
      amount: '20.00',
      exchangeRate: '300.0000',
      amountLkr: '6000.00',
    });
    expect(await totals()).toMatchObject({ committed: '6000.00', available: '4000.00' });
    // USD 20 at 300 = 6,000 more than the 4,000 left.
    await expect(
      createExpense(staff, { ...usd('20', '300'), paymentSource: 'USER_ACCOUNT' as const, submit: false }),
    ).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });

    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    // The card was charged at 305: the balance drops by LKR 6,100 and the request takes the actual rate.
    await expect(
      recordPayment(staff, e.id, { version: e.version, paidAt: now(), slipOrTxnNo: 'CARD1', amount: '20' }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await recordPayment(staff, e.id, {
      version: e.version,
      paidAt: now(),
      slipOrTxnNo: 'CARD1',
      amount: '20',
      exchangeRate: '305',
    });
    const paid = await expenses.getDetail(staff, e.id);
    expect(paid).toMatchObject({ exchangeRate: '305.0000', amountLkr: '6100.00' });
    expect(paid.payment).toMatchObject({ amount: '6100.00', currency: 'LKR', amountLkr: '6100.00' });
    expect(await totals()).toMatchObject({ balance: '3900.00' });

    // USD 200 × 300 = LKR 60,000 → the "High" band (Finance, then Director), not the USD figure.
    const big = await createExpense(staff, { ...usd('200', '300'), submit: true });
    expect(big.steps.map((s) => s.label)).toEqual(['Finance', 'Director']);
  });

  it('an LKR top-up paid from a USD account needs a rate; each account moves in its own currency', async () => {
    const dollars = await usdAccount('1000');
    const fin = await authFor(f.fin.id);
    let e = await createExpense(fin, {
      requestType: 'TOP_UP',
      bankAccountId: f.office.id,
      scope: 'GENERAL',
      expenseDate: '2026-10-15',
      amount: '30000',
      currency: 'LKR',
      description: 'Top-up from USD',
      fileIds: [],
      submit: true,
    });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    const pay = {
      version: e.version,
      paidAt: now(),
      bankAccountId: dollars.id,
      slipOrTxnNo: 'FX1',
      amount: '30000',
    };
    await expect(recordPayment(fin, e.id, pay)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    // A bank figure more than a cent away from LKR 30,000 ÷ 300 is rejected.
    await expect(
      recordPayment(fin, e.id, { ...pay, exchangeRate: '300', accountAmount: '99' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await recordPayment(fin, e.id, { ...pay, exchangeRate: '300' });

    const detail = await expenses.getDetail(fin, e.id);
    expect(detail).toMatchObject({ currency: 'LKR', amountLkr: '30000.00', exchangeRate: null });
    expect(detail.payment).toMatchObject({
      amount: '100.00',
      currency: 'USD',
      exchangeRate: '300.0000',
      amountLkr: '30000.00',
    });

    const list = await accounts.list({});
    const bal = (id: string) => list.find((a) => a.id === id)!.totals.balance;
    expect(bal(dollars.id)).toBe('900.00');
    expect(bal(f.office.id)).toBe('40000.00');
    const ledger = await accounts.detail(fin, dollars.id);
    expect(ledger.entries).toMatchObject([
      {
        debit: '100.00',
        balance: '900.00',
        original: { amount: '30000.00', currency: 'LKR', exchangeRate: '300.0000' },
      },
    ]);

    const m = await accountBalances({ dateBasis: 'paidAt' });
    expect(m.accounts.find((a) => a.accountId === dollars.id)).toMatchObject({
      currency: 'USD',
      opening: '1000.00',
      moneyOut: '100.00',
      closing: '900.00',
    });
    expect(m.totalsByCurrency.map((t) => [t.currency, t.closing])).toEqual([
      ['LKR', '40000.00'],
      ['USD', '900.00'],
    ]);
  });

  it('a USD expense paid from the USD account debits dollars and keeps the actual rate for LKR reports', async () => {
    const dollars = await usdAccount('1000');
    const staff = await authFor(f.staff.id);
    const fin = await authFor(f.fin.id);
    let e = await createExpense(staff, { ...usd('50', '300'), submit: true });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: now(),
      bankAccountId: dollars.id,
      slipOrTxnNo: 'FX2',
      amount: '50',
      exchangeRate: '302',
    });
    const detail = await expenses.getDetail(fin, e.id);
    expect(detail).toMatchObject({ amountLkr: '15100.00', exchangeRate: '302.0000' });
    expect(detail.payment).toMatchObject({ amount: '50.00', currency: 'USD' });
    expect((await accounts.list({ type: 'COMPANY' })).find((a) => a.id === dollars.id)!.totals.balance).toBe(
      '950.00',
    );
    expect((await byCategory({ dateBasis: 'expenseDate' })).map((c) => c.total)).toEqual(['15100.00']);
  });

  it('adjustments on a USD account are in USD with a rate', async () => {
    const dollars = await usdAccount('1000');
    const fin = await authFor(f.fin.id);
    const proof = async () => [(await proofFile(f.fin.id)).id];
    const base = {
      requestType: 'ADJUSTMENT' as const,
      adjustmentDirection: 'DEBIT' as const,
      categoryId: f.bankCharges.id,
      bankAccountId: dollars.id,
      scope: 'GENERAL' as const,
      expenseDate: '2026-10-15',
      amount: '15',
      description: 'SWIFT charge',
      submit: true,
    };
    await expect(
      createExpense(fin, { ...base, currency: 'LKR', fileIds: await proof() }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const e = await createExpense(fin, {
      ...base,
      currency: 'USD',
      exchangeRate: '300',
      fileIds: await proof(),
    });
    expect(await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version)).toMatchObject({
      status: 'PAID',
      amountLkr: '4500.00',
    });
    expect((await accounts.list({ type: 'COMPANY' })).find((a) => a.id === dollars.id)!.totals.balance).toBe(
      '985.00',
    );
    expect((await adjustments({ dateBasis: 'expenseDate' })).totals.debit).toBe('4500.00');
  });
});

describe('transfers between accounts', () => {
  beforeEach(async () => {
    await prisma.expenseCategory.create({
      data: { code: 'TRF', name: 'Account transfer', appliesTo: 'GENERAL', kind: 'TRANSFER' },
    });
    await prisma.approvalRule.create({
      data: {
        name: 'Transfers',
        requestType: 'TRANSFER',
        minAmount: '0',
        levels: {
          create: [{ levelNo: 1, approverType: 'ROLE', roleId: f.directorRole.id, label: 'Director' }],
        },
      },
    });
    await prisma.bankAccount.update({ where: { id: f.company.id }, data: { openingBalance: '100000' } });
  });

  const transfer = (
    amount: string,
    bankAccountId: string,
    fileIds: string[],
    extra: { fromAccountId?: string; currency?: 'LKR' | 'USD'; exchangeRate?: string; toAmount?: string } = {},
  ) => ({
    requestType: 'TRANSFER' as const,
    bankAccountId,
    fromAccountId: extra.fromAccountId ?? null,
    scope: 'GENERAL' as const,
    expenseDate: '2026-10-20',
    amount,
    currency: extra.currency ?? ('LKR' as const),
    exchangeRate: extra.exchangeRate ?? null,
    toAmount: extra.toAmount ?? null,
    description: 'Return unused site money',
    fileIds,
    submit: true,
  });
  const balances = async () => {
    const list = await accounts.list({});
    return (id: string) => list.find((a) => a.id === id)!.totals;
  };

  it('staff send from their office account; posted to both accounts on approval, never as spend', async () => {
    const staff = await authFor(f.staff.id);
    await expect(createExpense(staff, transfer('4000', f.company.id, []))).rejects.toMatchObject({
      code: 'BUSINESS_RULE', // proof required
    });
    let e = await createExpense(staff, transfer('4000', f.company.id, [(await proofFile(f.staff.id)).id]));
    expect(e).toMatchObject({ status: 'PENDING_APPROVAL', paymentSource: 'USER_ACCOUNT', toAmount: '4000.00' });
    expect(e.fromAccount?.id).toBe(f.office.id);
    expect(e.bankAccount?.id).toBe(f.company.id);
    let t = await balances();
    expect(t(f.office.id)).toMatchObject({ committed: '4000.00', available: '6000.00' });
    expect(t(f.company.id)).toMatchObject({ incoming: '4000.00', balance: '100000.00' });

    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e).toMatchObject({ status: 'PAID' });
    expect(e.referenceNo).toBeTruthy();
    expect(e.can.pay).toBe(false);
    t = await balances();
    expect(t(f.office.id)).toMatchObject({ balance: '6000.00', committed: '0.00' });
    expect(t(f.company.id)).toMatchObject({ balance: '104000.00', incoming: '0.00' });

    const office = await accounts.detail(staff, f.office.id);
    expect(office.entries.map((x) => [x.requestType, x.debit, x.credit, x.balance])).toEqual([
      ['TRANSFER', '4000.00', null, '6000.00'],
    ]);
    expect(office.entries[0]!.description).toContain('Transfer to Main');
    const company = await accounts.detail(await authFor(f.fin.id), f.company.id);
    expect(company.entries.map((x) => [x.debit, x.credit, x.balance])).toEqual([
      [null, '4000.00', '104000.00'],
    ]);

    const m = await accountBalances({ dateBasis: 'paidAt' });
    expect(m.rows.map((r) => [r.accountId, r.kind, r.amount]).sort()).toEqual(
      [
        [f.company.id, 'TRANSFER_IN', '4000.00'],
        [f.office.id, 'TRANSFER_OUT', '4000.00'],
      ].sort(),
    );
    expect(await byCategory({ dateBasis: 'expenseDate' })).toEqual([]);
  });

  it('cannot exceed the office balance, send to the same account, or send from someone else’s account', async () => {
    const staff = await authFor(f.staff.id);
    const proof = async () => [(await proofFile(f.staff.id)).id];
    await expect(createExpense(staff, transfer('10000.01', f.company.id, await proof()))).rejects.toMatchObject(
      { code: 'BUSINESS_RULE' },
    );
    await expect(createExpense(staff, transfer('10', f.office.id, await proof()))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(
      createExpense(staff, transfer('10', f.office.id, await proof(), { fromAccountId: f.company.id })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('Finance moves money between company accounts across currencies with a rate', async () => {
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
    const fin = await authFor(f.fin.id);
    const proof = async () => [(await proofFile(f.fin.id)).id];
    const usd = { fromAccountId: dollars.id, currency: 'USD' as const };
    // USD → LKR needs a rate; the amount must be in the sending account's currency.
    await expect(createExpense(fin, transfer('100', f.company.id, await proof(), usd))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(
      createExpense(fin, transfer('100', f.company.id, await proof(), { fromAccountId: dollars.id })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    let e = await createExpense(
      fin,
      transfer('100', f.company.id, await proof(), { ...usd, exchangeRate: '300' }),
    );
    expect(e).toMatchObject({ currency: 'USD', amount: '100.00', amountLkr: '30000.00', toAmount: '30000.00' });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);

    // LKR → USD: the receiving bank's figure is accepted when within a cent.
    await expect(
      createExpense(
        fin,
        transfer('10000', dollars.id, await proof(), {
          fromAccountId: f.company.id,
          exchangeRate: '301',
          toAmount: '40',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    let back = await createExpense(
      fin,
      transfer('10000', dollars.id, await proof(), {
        fromAccountId: f.company.id,
        exchangeRate: '301',
        toAmount: '33.23',
      }),
    );
    expect(back).toMatchObject({ currency: 'LKR', amountLkr: '10000.00', toAmount: '33.23' });
    back = await expenses.approvalAction(await authFor(f.d1.id), back.id, 'approve', back.version);

    const t = await balances();
    expect(t(dollars.id).balance).toBe('933.23');
    expect(t(f.company.id).balance).toBe('120000.00');
    const ledger = await accounts.detail(fin, f.company.id);
    expect(ledger.entries).toMatchObject([
      { credit: '30000.00', original: { amount: '100.00', currency: 'USD', exchangeRate: '300.0000' } },
      { debit: '10000.00', original: null },
    ]);
  });
});

describe('account assignment', () => {
  it('moves a user to a new account and keeps one open assignment per user', async () => {
    const second = await prisma.bankAccount.create({
      data: { type: 'USER', name: 'Second', bankName: 'BOC', accountNumber: '222', accountName: 'Staff' },
    });
    await accounts.assign(second.id, f.staff.id, { actorId: f.fin.id });
    expect((await accounts.mine(f.staff.id))?.id).toBe(second.id);
    expect(
      await prisma.bankAccountAssignment.count({ where: { userId: f.staff.id, unassignedAt: null } }),
    ).toBe(1);
    // One account may be shared by several users.
    const colleague = await makeUser([f.staffRole.id], 'colleague');
    const shared = await accounts.assign(second.id, colleague.id, { actorId: f.fin.id });
    expect(shared.holders).toHaveLength(2);
  });
});
