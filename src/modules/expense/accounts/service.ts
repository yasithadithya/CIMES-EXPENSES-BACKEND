import { Prisma, type BankAccount, type BankAccountType } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma, type Db } from '../../../core/db';
import { BusinessRuleError, NotFoundError, ValidationError, fieldError } from '../../../core/http';
import { recordAudit, type AuditActor } from '../../audit';
import { BASE_CURRENCY, type Currency } from '../currency';

/**
 * Office (USER) and company (COMPANY) bank accounts.
 *
 * Balance of an account = opening balance
 *   + paid top-ups received − posted debit adjustments + posted credit adjustments
 *   − payments made from it (expenses, in full or in part, and top-ups sent to office accounts)
 *   + posted transfers received (toAmount) − posted transfers sent (amount)
 *   + posted project income received.
 * Automatic bank charges (on payments and transfers) are ordinary posted debit adjustments.
 * "Committed" = expenses, debit adjustments and transfers out (with their bank charge) still pending approval
 * or approved but not yet paid (for a part-paid expense, the part still to pay).
 * Available = balance − committed (what a new expense is checked against).
 *
 * All figures are in the account's own currency. Office accounts are LKR, so their entries count at
 * Expense.amountLkr (a USD expense uses its rate). Entries posted directly to a USD company account are
 * adjustments and income, which are always in the account's currency. Payments are stored in the paying
 * account's currency.
 */

const ZERO = new Prisma.Decimal(0);
type OpenStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'PARTIALLY_PAID';
const OPEN: OpenStatus[] = ['PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_PAID'];

/**
 * Posted entries of the account they are booked on. Paid expenses are left out: their money is counted
 * payment by payment, on the account each payment was made from.
 */
export const POSTED_ON_OWN_ACCOUNT: Prisma.ExpenseWhereInput = {
  status: 'PAID',
  requestType: { not: 'EXPENSE' },
};

/** True when the payment covers only a part of the request. */
export function isPartPayment(p: { requestAmount: Prisma.Decimal }, e: { amount: Prisma.Decimal }): boolean {
  return p.requestAmount.lessThan(e.amount);
}

export interface AccountTotals {
  balance: Prisma.Decimal;
  committed: Prisma.Decimal;
  incoming: Prisma.Decimal;
}

const holderInclude = {
  assignments: {
    where: { unassignedAt: null },
    orderBy: { assignedAt: 'asc' },
    include: { user: { select: { id: true, fullName: true, username: true } } },
  },
  _count: { select: { expenses: true, payments: true, transfersOut: true } },
} as const satisfies Prisma.BankAccountInclude;

type AccountRef = Pick<BankAccount, 'id' | 'openingBalance' | 'currency'>;

/** An entry's amount in the currency of the account it is posted to. */
function inAccountCurrency(
  account: Pick<BankAccount, 'currency'>,
  e: { amount: Prisma.Decimal; amountLkr: Prisma.Decimal },
) {
  return account.currency === BASE_CURRENCY ? e.amountLkr : e.amount;
}

type AccountRow = Prisma.BankAccountGetPayload<{ include: typeof holderInclude }>;

/** Number of requests, payments and transfers touching the account. */
function usage(a: AccountRow): number {
  return a._count.expenses + a._count.payments + a._count.transfersOut;
}

function toDto(a: AccountRow) {
  return {
    id: a.id,
    type: a.type,
    name: a.name,
    bankName: a.bankName,
    branch: a.branch,
    accountNumber: a.accountNumber,
    accountName: a.accountName,
    currency: a.currency,
    openingBalance: a.openingBalance.toFixed(2),
    openingDate: a.openingDate.toISOString().slice(0, 10),
    transferCharge: a.transferCharge?.toFixed(2) ?? null,
    notes: a.notes,
    isActive: a.isActive,
    inUse: usage(a) > 0,
    holders: a.assignments.map((x) => ({
      id: x.user.id,
      fullName: x.user.fullName,
      username: x.user.username,
      assignedAt: x.assignedAt,
    })),
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

function totalsDto(a: Pick<BankAccount, 'openingBalance'>, t: AccountTotals | undefined) {
  const balance = t?.balance ?? a.openingBalance;
  const committed = t?.committed ?? ZERO;
  return {
    openingBalance: a.openingBalance.toFixed(2),
    balance: balance.toFixed(2),
    committed: committed.toFixed(2),
    available: balance.minus(committed).toFixed(2),
    incoming: (t?.incoming ?? ZERO).toFixed(2),
  };
}

/** Balances for several accounts in one query. `excludeExpenseId` leaves out what one entry has committed (the one being edited or paid). */
export async function computeTotals(db: Db, accounts: AccountRef[], excludeExpenseId?: string) {
  const result = new Map<string, AccountTotals>();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  for (const a of accounts) result.set(a.id, { balance: a.openingBalance, committed: ZERO, incoming: ZERO });
  if (accounts.length === 0) return result;
  const groups = await db.expense.groupBy({
    by: ['bankAccountId', 'requestType', 'adjustmentDirection', 'status'],
    where: {
      bankAccountId: { in: accounts.map((a) => a.id) },
      status: { in: ['PAID', ...OPEN] },
      ...(excludeExpenseId ? { id: { not: excludeExpenseId } } : {}),
    },
    _sum: { amount: true, amountLkr: true, toAmount: true, paidAmount: true, paidAmountLkr: true },
  });
  for (const g of groups) {
    const t = g.bankAccountId ? result.get(g.bankAccountId) : undefined;
    const account = g.bankAccountId ? byId.get(g.bankAccountId) : undefined;
    if (!t || !account) continue;
    if (g.requestType === 'EXPENSE') {
      // Paid parts are counted through their payments; only the part still to pay is committed here.
      if (g.status !== 'PAID')
        t.committed = t.committed.plus(
          inAccountCurrency(account, {
            amount: (g._sum.amount ?? ZERO).minus(g._sum.paidAmount ?? ZERO),
            amountLkr: (g._sum.amountLkr ?? ZERO).minus(g._sum.paidAmountLkr ?? ZERO),
          }),
        );
      continue;
    }
    // A transfer is received as toAmount, already in the receiving account's currency.
    const sum =
      g.requestType === 'TRANSFER'
        ? (g._sum.toAmount ?? ZERO)
        : inAccountCurrency(account, {
            amount: g._sum.amount ?? ZERO,
            amountLkr: g._sum.amountLkr ?? ZERO,
          });
    const isCredit =
      g.requestType === 'TOP_UP' ||
      g.requestType === 'TRANSFER' ||
      g.requestType === 'INCOME' ||
      (g.requestType === 'ADJUSTMENT' && g.adjustmentDirection === 'CREDIT');
    if (g.status === 'PAID') {
      t.balance = isCredit ? t.balance.plus(sum) : t.balance.minus(sum);
    } else if (isCredit) {
      if (g.requestType !== 'ADJUSTMENT') t.incoming = t.incoming.plus(sum);
    } else {
      t.committed = t.committed.plus(sum);
    }
  }
  // Transfers sent: `amount` is in the sending account's currency.
  const sent = await db.expense.groupBy({
    by: ['fromAccountId', 'status'],
    where: {
      requestType: 'TRANSFER',
      fromAccountId: { in: accounts.map((a) => a.id) },
      status: { in: ['PAID', ...OPEN] },
      ...(excludeExpenseId ? { id: { not: excludeExpenseId } } : {}),
    },
    _sum: { amount: true, bankCharge: true },
  });
  for (const g of sent) {
    const t = g.fromAccountId ? result.get(g.fromAccountId) : undefined;
    if (!t) continue;
    const sum = g._sum.amount ?? ZERO;
    if (g.status === 'PAID') t.balance = t.balance.minus(sum);
    // Until it is posted, the bank's fee is committed with the transfer (afterwards it is its own posted entry).
    else t.committed = t.committed.plus(sum).plus(g._sum.bankCharge ?? ZERO);
  }
  const paidOut = await db.payment.groupBy({
    by: ['bankAccountId'],
    // Money already gone always counts, also for `excludeExpenseId` (earlier parts of a split payment).
    where: { bankAccountId: { in: accounts.map((a) => a.id) } },
    _sum: { amount: true },
  });
  for (const g of paidOut) {
    const t = g.bankAccountId ? result.get(g.bankAccountId) : undefined;
    if (t) t.balance = t.balance.minus(g._sum.amount ?? ZERO);
  }
  return result;
}

/** The caller's current office account (USER type, open assignment), or null. */
export async function currentAccountOf(db: Db, userId: string) {
  const a = await db.bankAccountAssignment.findFirst({
    where: { userId, unassignedAt: null, account: { type: 'USER' } },
    include: { account: true },
  });
  return a?.account ?? null;
}

/** Available balance of an account, optionally ignoring what one entry has committed. */
export async function availableBalance(
  db: Db,
  account: AccountRef,
  excludeExpenseId?: string,
): Promise<Prisma.Decimal> {
  const t = (await computeTotals(db, [account], excludeExpenseId)).get(account.id)!;
  return t.balance.minus(t.committed);
}

export async function isHolder(db: Db, accountId: string, userId: string): Promise<boolean> {
  return (await db.bankAccountAssignment.count({ where: { accountId, userId, unassignedAt: null } })) > 0;
}

function canSeeAll(auth: AuthContext): boolean {
  return auth.permissions.has('account.view.all') || auth.permissions.has('account.manage');
}

// ───────────── Queries ─────────────

export async function list(filter: { type?: BankAccountType; isActive?: boolean }) {
  const rows = await prisma.bankAccount.findMany({
    where: {
      ...(filter.type ? { type: filter.type } : {}),
      ...(filter.isActive === undefined ? {} : { isActive: filter.isActive }),
    },
    include: holderInclude,
    orderBy: [{ type: 'asc' }, { isActive: 'desc' }, { name: 'asc' }],
  });
  const totals = await computeTotals(prisma, rows);
  return rows.map((r) => ({ ...toDto(r), totals: totalsDto(r, totals.get(r.id)) }));
}

/** Compact list for pickers (active accounts only). */
export async function options(type?: BankAccountType, auth?: AuthContext) {
  const rows = await prisma.bankAccount.findMany({
    where: { isActive: true, ...(type ? { type } : {}) },
    include: holderInclude,
    orderBy: [{ type: 'asc' }, { name: 'asc' }],
  });
  // Balances of other people's office accounts are shown only to Finance (to choose the paying account).
  const withBalance = !!auth && (canSeeAll(auth) || auth.permissions.has('expense.payment.record'));
  const userAccounts = withBalance ? rows.filter((r) => r.type === 'USER') : [];
  const totals = await computeTotals(prisma, userAccounts);
  return rows.map((r) => ({
    available: withBalance && r.type === 'USER' ? totalsDto(r, totals.get(r.id)).available : null,
    id: r.id,
    type: r.type,
    name: r.name,
    bankName: r.bankName,
    accountNumber: r.accountNumber,
    currency: r.currency,
    transferCharge: r.transferCharge?.toFixed(2) ?? null,
    holders: r.assignments.map((x) => x.user.fullName),
  }));
}

export async function mine(userId: string) {
  const assignment = await prisma.bankAccountAssignment.findFirst({
    where: { userId, unassignedAt: null, account: { type: 'USER' } },
    include: { account: { include: holderInclude } },
  });
  if (!assignment) return null;
  const a = assignment.account;
  const totals = await computeTotals(prisma, [a]);
  return { ...toDto(a), totals: totalsDto(a, totals.get(a.id)) };
}

/**
 * Account summary + ledger for holders and for account.view.all / account.manage.
 * Top-ups received, adjustments, transfers and project income, plus every payment made from the account
 * (expenses, in full or in part, and top-ups sent).
 */
export async function detail(auth: AuthContext, id: string) {
  const a = await prisma.bankAccount.findUnique({ where: { id }, include: holderInclude });
  if (!a || (!canSeeAll(auth) && !(await isHolder(prisma, id, auth.user.id))))
    throw new NotFoundError('Account not found');
  const totals = await computeTotals(prisma, [a]);

  const [posted, payments, open] = await Promise.all([
    prisma.expense.findMany({
      where: {
        ...POSTED_ON_OWN_ACCOUNT,
        OR: [{ bankAccountId: id }, { fromAccountId: id }],
      },
      include: {
        category: { select: { name: true } },
        bankAccount: { select: { name: true, accountNumber: true } },
        fromAccount: { select: { name: true, accountNumber: true } },
      },
    }),
    prisma.payment.findMany({
      where: { bankAccountId: id },
      include: {
        expense: {
          include: {
            category: { select: { name: true } },
            bankAccount: { select: { name: true, accountNumber: true } },
            fromAccount: { select: { name: true, accountNumber: true } },
          },
        },
      },
    }),
    prisma.expense.findMany({
      where: { OR: [{ bankAccountId: id }, { fromAccountId: id }], status: { in: OPEN } },
      include: {
        category: { select: { name: true } },
        bankAccount: { select: { name: true, accountNumber: true } },
        fromAccount: { select: { name: true, accountNumber: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set([...posted, ...payments.map((p) => p.expense), ...open].map((e) => e.submittedById))] } },
    select: { id: true, fullName: true },
  });
  const names = new Map(users.map((u) => [u.id, u.fullName]));

  const acct = (x: { name: string; accountNumber: string }) => `${x.name} (${x.accountNumber})`;
  /** Label for a transfer seen from this account. */
  const transferText = (e: (typeof open)[number] | (typeof posted)[number]) =>
    e.bankAccountId === id
      ? `Transfer from ${e.fromAccount ? acct(e.fromAccount) : 'another account'} · ${e.description}`
      : `Transfer to ${e.bankAccount ? acct(e.bankAccount) : 'another account'} · ${e.description}`;

  // One movement per posted entry, and one per payment made from this account.
  const movements = [
    ...posted.map((e) => ({ e, payment: null, at: e.paidAt, recorded: e.createdAt })),
    ...payments.map((p) => ({ e: p.expense, payment: p, at: p.paidAt, recorded: p.createdAt })),
  ].sort(
    (x, y) =>
      (x.at?.getTime() ?? 0) - (y.at?.getTime() ?? 0) ||
      x.e.createdAt.getTime() - y.e.createdAt.getTime() ||
      x.recorded.getTime() - y.recorded.getTime(),
  );

  let running = a.openingBalance;
  const entries = movements.map(({ e, payment, at }) => {
    // A top-up is money in for the office account it went to, money out for the company account it was paid from.
    // A transfer is money in for the receiving account (bankAccountId), money out for the sender (fromAccountId).
    // Project income is money in for the account that received it.
    const own = !payment && e.bankAccountId === id;
    const isTransfer = e.requestType === 'TRANSFER';
    const credit =
      own &&
      (e.requestType === 'TOP_UP' ||
        isTransfer ||
        e.requestType === 'INCOME' ||
        (e.requestType === 'ADJUSTMENT' && e.adjustmentDirection === 'CREDIT'));
    // Entries posted to this account use its currency; payments made from it use the payment amount (already in
    // its currency). Transfers: the sender's amount, or what the receiver got (toAmount).
    const amount = isTransfer
      ? own
        ? (e.toAmount ?? e.amount)
        : e.amount
      : own
        ? inAccountCurrency(a, e)
        : (payment?.amount ?? e.amount);
    running = credit ? running.plus(amount) : running.minus(amount);
    // The other side of a cross-currency transfer, shown as the "original" amount.
    const transferOther =
      isTransfer && own && e.currency !== a.currency
        ? {
            amount: e.amount.toFixed(2),
            currency: e.currency,
            exchangeRate: e.exchangeRate?.toFixed(4) ?? null,
          }
        : null;
    return {
      id: e.id,
      date: at,
      referenceNo: e.referenceNo,
      requestType: e.requestType,
      adjustmentDirection: e.adjustmentDirection,
      category: e.category.name,
      description: isTransfer
        ? transferText(e)
        : !own && e.requestType === 'TOP_UP' && e.bankAccount
          ? `Top-up to ${acct(e.bankAccount)}`
          : payment && isPartPayment(payment, e)
            ? `${e.description} (part payment)`
            : e.description,
      payeeName: e.payeeName,
      submittedBy: names.get(e.submittedById) ?? 'Unknown',
      debit: credit ? null : amount.toFixed(2),
      credit: credit ? amount.toFixed(2) : null,
      balance: running.toFixed(2),
      original: isTransfer
        ? transferOther
        : e.currency !== a.currency
          ? {
              amount: (payment?.requestAmount ?? e.amount).toFixed(2),
              currency: e.currency,
              exchangeRate: (payment?.exchangeRate ?? e.exchangeRate)?.toFixed(4) ?? null,
            }
          : null,
    };
  });

  return {
    account: toDto(a),
    totals: totalsDto(a, totals.get(a.id)),
    entries,
    open: open.map((e) => {
      const isTransfer = e.requestType === 'TRANSFER';
      const own = e.bankAccountId === id;
      return {
        id: e.id,
        referenceNo: e.referenceNo,
        requestType: e.requestType,
        adjustmentDirection: e.adjustmentDirection,
        status: e.status as OpenStatus,
        category: e.category.name,
        description: isTransfer ? transferText(e) : e.description,
        submittedBy: names.get(e.submittedById) ?? 'Unknown',
        amount: (isTransfer
          ? own
            ? (e.toAmount ?? e.amount)
            : e.amount
          : inAccountCurrency(a, {
              amount: e.amount.minus(e.paidAmount),
              amountLkr: e.amountLkr.minus(e.paidAmountLkr),
            })
        ).toFixed(2),
        /** Money expected in (top-ups, transfers and income received) rather than committed out. */
        incoming:
          e.requestType === 'TOP_UP' ||
          e.requestType === 'INCOME' ||
          (isTransfer && own) ||
          (e.requestType === 'ADJUSTMENT' && e.adjustmentDirection === 'CREDIT'),
        createdAt: e.createdAt,
      };
    }),
  };
}

// ───────────── Commands ─────────────

export interface AccountInput {
  type: BankAccountType;
  name: string;
  bankName: string;
  branch?: string | null;
  accountNumber: string;
  accountName: string;
  currency: Currency;
  openingBalance: string;
  openingDate: string;
  /** Standard bank charge per transfer / payment, in the account's currency. */
  transferCharge?: string | null;
  notes?: string | null;
}

/** USD (or any non-LKR) accounts are company accounts only; office accounts are always LKR. */
function assertCurrencyAllowed(type: BankAccountType, currency: string) {
  if (currency !== BASE_CURRENCY && type !== 'COMPANY')
    throw fieldError('currency', 'Only company accounts can be in USD');
}

function data(input: Omit<AccountInput, 'type'>) {
  return {
    name: input.name,
    bankName: input.bankName,
    branch: input.branch || null,
    accountNumber: input.accountNumber,
    accountName: input.accountName,
    currency: input.currency,
    openingBalance: new Prisma.Decimal(input.openingBalance),
    openingDate: new Date(`${input.openingDate}T00:00:00Z`),
    transferCharge: input.transferCharge ? new Prisma.Decimal(input.transferCharge) : null,
    notes: input.notes || null,
  };
}

async function load(db: Db, id: string) {
  const a = await db.bankAccount.findUnique({ where: { id }, include: holderInclude });
  if (!a) throw new NotFoundError('Account not found');
  return a;
}

export async function create(input: AccountInput, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    if (await tx.bankAccount.findUnique({ where: { accountNumber: input.accountNumber } })) {
      throw fieldError('accountNumber', 'This account number already exists');
    }
    assertCurrencyAllowed(input.type, input.currency);
    const r = await tx.bankAccount.create({
      data: { type: input.type, ...data(input) },
      include: holderInclude,
    });
    await recordAudit(tx, {
      ...actor,
      action: 'bankAccount.created',
      entityType: 'BankAccount',
      entityId: r.id,
      after: toDto(r),
    });
    return r;
  });
  return toDto(row);
}

export async function update(id: string, input: Omit<AccountInput, 'type'>, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await load(tx, id);
    const clash = await tx.bankAccount.findFirst({
      where: { accountNumber: input.accountNumber, id: { not: id } },
    });
    if (clash) throw fieldError('accountNumber', 'This account number already exists');
    if (input.currency !== before.currency) {
      assertCurrencyAllowed(before.type, input.currency);
      if (usage(before) > 0) {
        throw fieldError('currency', 'The currency cannot change once the account has transactions');
      }
    }
    const r = await tx.bankAccount.update({ where: { id }, data: data(input), include: holderInclude });
    await recordAudit(tx, {
      ...actor,
      action: 'bankAccount.updated',
      entityType: 'BankAccount',
      entityId: id,
      before: toDto(before),
      after: toDto(r),
    });
    return r;
  });
  return toDto(row);
}

export async function setActive(id: string, isActive: boolean, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await load(tx, id);
    if (!isActive && before.assignments.length > 0) {
      throw new BusinessRuleError('Remove the users from this account before deactivating it');
    }
    const r = await tx.bankAccount.update({ where: { id }, data: { isActive }, include: holderInclude });
    await recordAudit(tx, {
      ...actor,
      action: isActive ? 'bankAccount.activated' : 'bankAccount.deactivated',
      entityType: 'BankAccount',
      entityId: id,
      before: { isActive: before.isActive },
      after: { isActive },
    });
    return r;
  });
  return toDto(row);
}

/** Gives a user this office account. Any other office account the user holds is released first. */
export async function assign(id: string, userId: string, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    const account = await load(tx, id);
    if (account.type !== 'USER')
      throw new BusinessRuleError('Only office (user) accounts can be assigned to users');
    if (!account.isActive) throw new BusinessRuleError('This account is inactive');
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive) throw new ValidationError('User not found or inactive');
    const current = await tx.bankAccountAssignment.findFirst({ where: { userId, unassignedAt: null } });
    if (current?.accountId === id) throw new BusinessRuleError(`${user.fullName} already uses this account`);
    const now = new Date();
    if (current)
      await tx.bankAccountAssignment.update({ where: { id: current.id }, data: { unassignedAt: now } });
    await tx.bankAccountAssignment.create({
      data: { accountId: id, userId, assignedAt: now, assignedById: actor.actorId ?? null },
    });
    await recordAudit(tx, {
      ...actor,
      action: 'bankAccount.assigned',
      entityType: 'BankAccount',
      entityId: id,
      before: current ? { userId, previousAccountId: current.accountId } : null,
      after: { userId, fullName: user.fullName },
    });
    return load(tx, id);
  });
  return toDto(row);
}

export async function unassign(id: string, userId: string, actor: AuditActor) {
  const row = await prisma.$transaction(async (tx) => {
    await load(tx, id);
    const current = await tx.bankAccountAssignment.findFirst({
      where: { accountId: id, userId, unassignedAt: null },
    });
    if (!current) throw new BusinessRuleError('This user does not use this account');
    await tx.bankAccountAssignment.update({ where: { id: current.id }, data: { unassignedAt: new Date() } });
    await recordAudit(tx, {
      ...actor,
      action: 'bankAccount.unassigned',
      entityType: 'BankAccount',
      entityId: id,
      before: { userId },
      after: null,
    });
    return load(tx, id);
  });
  return toDto(row);
}
