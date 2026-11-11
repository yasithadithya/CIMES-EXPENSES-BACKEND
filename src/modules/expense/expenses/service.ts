import { Prisma, type Expense, type ExpenseStatus } from '@prisma/client';
import type { z } from 'zod';
import type { AuthContext } from '../../../core/auth';
import { prisma, withTx, type Tx } from '../../../core/db';
import { events } from '../../../core/events';
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  fieldError,
  skipTake,
} from '../../../core/http';
import { actorFrom, recordAudit } from '../../audit';
import { listForOwner, syncAttachments } from '../../files';
import { availableBalance, currentAccountOf } from '../accounts/service';
import { act, isEligible, snapshotSteps, type ApprovalAction } from '../approvals/engine';
import { BASE_CURRENCY, convert, toLkr, type Currency } from '../currency';
import { formatLkr } from '../format';
import { canViewExpense } from './access';
import { buildLines, syncLines, type LineInput } from './lines';
import type { expenseInput, listAllQuery } from './schemas';

export const EXPENSE_OWNER = 'EXPENSE';
const EXPENSE_FILE_KINDS = ['RECEIPT', 'PRODUCT_PHOTO', 'OTHER'] as const;

type ExpenseInput = z.output<typeof expenseInput>;
type ListQuery = z.output<typeof listAllQuery>;

const accountRefSelect = {
  select: {
    id: true,
    type: true,
    name: true,
    bankName: true,
    accountNumber: true,
    currency: true,
    transferCharge: true,
  },
} as const;

function accountRef(a: Prisma.BankAccountGetPayload<typeof accountRefSelect> | null) {
  return a ? { ...a, transferCharge: a.transferCharge?.toFixed(2) ?? null } : null;
}

const summaryInclude = {
  project: { select: { id: true, code: true, name: true } },
  bankAccount: accountRefSelect,
  fromAccount: accountRefSelect,
  payFromAccount: accountRefSelect,
  category: { select: { id: true, code: true, name: true, parent: { select: { name: true } } } },
  lines: { select: { projectId: true, categoryId: true } },
} as const satisfies Prisma.ExpenseInclude;

type SummaryRow = Prisma.ExpenseGetPayload<{ include: typeof summaryInclude }>;

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function userRefs(ids: (string | null | undefined)[]) {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  const users = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, fullName: true },
  });
  return new Map(users.map((u) => [u.id, u]));
}

async function toSummaries(rows: SummaryRow[]) {
  const users = await userRefs(rows.map((r) => r.submittedById));
  const steps = await prisma.expenseApprovalStep.findMany({
    where: {
      OR: rows
        .filter((r) => r.currentLevel !== null)
        .map((r) => ({ expenseId: r.id, cycle: r.currentCycle, levelNo: r.currentLevel as number })),
    },
    select: { expenseId: true, label: true },
  });
  const stepLabel = new Map(steps.map((s) => [s.expenseId, s.label]));
  return rows.map((r) => ({
    id: r.id,
    requestType: r.requestType,
    paymentSource: r.paymentSource,
    bankAccount: accountRef(r.bankAccount),
    fromAccount: accountRef(r.fromAccount),
    payFromAccount: accountRef(r.payFromAccount),
    toAmount: r.toAmount?.toFixed(2) ?? null,
    adjustmentDirection: r.adjustmentDirection,
    scope: r.scope,
    project: r.project,
    category: {
      id: r.category.id,
      code: r.category.code,
      name: r.category.name,
      parentName: r.category.parent?.name ?? null,
    },
    lineCount: Math.max(r.lines.length, 1),
    moreProjects: Math.max(new Set(r.lines.map((l) => l.projectId).filter((x) => !!x)).size - 1, 0),
    moreCategories: Math.max(new Set(r.lines.map((l) => l.categoryId)).size - 1, 0),
    expenseDate: dateOnly(r.expenseDate),
    amount: r.amount.toFixed(2),
    currency: r.currency,
    exchangeRate: r.exchangeRate?.toFixed(4) ?? null,
    amountLkr: r.amountLkr.toFixed(2),
    description: r.description,
    payeeName: r.payeeName,
    status: r.status,
    submittedBy: users.get(r.submittedById) ?? { id: r.submittedById, fullName: 'Unknown' },
    submittedAt: r.submittedAt,
    referenceNo: r.referenceNo,
    approvedAt: r.approvedAt,
    paidAt: r.paidAt,
    currentLevel: r.currentLevel,
    currentStepLabel: stepLabel.get(r.id) ?? null,
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

export type ExpenseSummary = Awaited<ReturnType<typeof toSummaries>>[number];

// ───────────── Validation ─────────────

/**
 * Who may raise each request type: expenses need expense.create; top-ups, adjustments and transfers also
 * allow account.manage (Finance). Project income is recorded by account.manage (Finance) only.
 */
export function canRaise(auth: AuthContext, requestType: Expense['requestType']): boolean {
  if (requestType === 'INCOME') return auth.permissions.has('account.manage');
  if (auth.permissions.has('expense.create')) return true;
  // Desktop expense entry (any bank account) raises expenses only.
  if (requestType === 'EXPENSE' && auth.permissions.has('expense.create.anyAccount')) return true;
  return requestType !== 'EXPENSE' && auth.permissions.has('account.manage');
}

/** Validated columns for an expense row. */
interface EntryData {
  requestType: Expense['requestType'];
  paymentSource: Expense['paymentSource'];
  bankAccountId: string | null;
  fromAccountId: string | null;
  /** EXPENSE only: the company account chosen to pay a company-account expense (desktop entry). */
  payFromAccountId?: string | null;
  toAmount: Prisma.Decimal | null;
  bankCharge: Prisma.Decimal | null;
  adjustmentDirection: Expense['adjustmentDirection'];
  scope: Expense['scope'];
  /** Project / category of the first line. */
  projectId: string | null;
  categoryId: string;
  payeeName: string;
  payeeDetails: string | null;
  currency: string;
  exchangeRate: Prisma.Decimal | null;
  amountLkr: Prisma.Decimal;
}

const NOT_A_TRANSFER = { fromAccountId: null, toAmount: null, bankCharge: null } as const;

/**
 * Currency columns for a request. A rate (LKR per 1 USD) is required for non-LKR amounts so approval
 * bands, LKR balances and reports always have an LKR value.
 */
function currencyData(input: ExpenseInput, currency: Currency) {
  if (currency === BASE_CURRENCY)
    return { currency, exchangeRate: null, amountLkr: new Prisma.Decimal(input.amount) };
  if (!input.exchangeRate)
    throw fieldError('exchangeRate', `Enter the conversion rate (LKR per 1 ${currency})`);
  const exchangeRate = new Prisma.Decimal(input.exchangeRate);
  return { currency, exchangeRate, amountLkr: toLkr(input.amount, currency, exchangeRate) };
}

async function validateCategory(
  tx: Tx,
  categoryId: string | null | undefined,
  kind: Expense['requestType'],
  scope: Expense['scope'],
  /** Field the error is reported on (a line of a split expense has its own). */
  field = 'categoryId',
) {
  if (!categoryId) throw fieldError(field, 'Choose a category');
  const category = await tx.expenseCategory.findUnique({
    where: { id: categoryId },
    include: { parent: true },
  });
  if (!category || !category.isActive || (category.parent && !category.parent.isActive)) {
    throw fieldError(field, 'Category not found or inactive');
  }
  // Asset-purchase categories are raised on ordinary expense requests.
  const usable = category.kind === kind || (kind === 'EXPENSE' && category.kind === 'ASSET_PURCHASE');
  if (!usable) throw fieldError(field, 'This category cannot be used here');
  if (category.appliesTo !== 'BOTH' && category.appliesTo !== scope) {
    throw fieldError(field, `This category applies to ${category.appliesTo.toLowerCase()} expenses only`);
  }
  const children = await tx.expenseCategory.count({ where: { parentId: category.id, isActive: true } });
  if (children > 0) throw fieldError(field, 'Choose a sub-category');
  return category;
}

/**
 * Account for a top-up, adjustment or income entry: the caller's own office account by default.
 * Any other account (including a company account) needs account.manage.
 */
async function resolveTargetAccount(
  tx: Tx,
  auth: AuthContext,
  bankAccountId: string | null | undefined,
  allowCompany: boolean,
) {
  const own = await currentAccountOf(tx, auth.user.id);
  const id = bankAccountId ?? own?.id;
  if (!id)
    throw fieldError('bankAccountId', 'No office account is assigned to you. Ask Finance to set one up.');
  const account = await tx.bankAccount.findUnique({ where: { id } });
  if (!account || !account.isActive) throw fieldError('bankAccountId', 'Account not found or inactive');
  if (account.type === 'COMPANY' && !allowCompany)
    throw fieldError('bankAccountId', 'Choose an office (user) account');
  const isOwn = own?.id === account.id;
  if (!isOwn && !auth.permissions.has('account.manage')) {
    throw new ForbiddenError('You can only raise this for your own office account');
  }
  return account;
}

function todayColombo(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
}

/**
 * A transfer between two accounts in the system. Staff can send from their own office account to any
 * account; account.manage (Finance) can transfer between any two accounts.
 * `amount` is in the sending account's currency. A rate (LKR per 1 USD) is needed when the accounts'
 * currencies differ, or the sender is USD (so the LKR value is known).
 * `bankCharge` is the bank's fee in the sending account's currency; it is posted as a linked bank charge
 * on the sending account when the transfer is approved.
 */
async function validateTransfer(tx: Tx, auth: AuthContext, input: ExpenseInput): Promise<EntryData> {
  const own = await currentAccountOf(tx, auth.user.id);
  const fromId = input.fromAccountId ?? own?.id;
  if (!fromId)
    throw fieldError(
      'fromAccountId',
      'No office account is assigned to you. Choose the account to send from.',
    );
  const from = await tx.bankAccount.findUnique({ where: { id: fromId } });
  if (!from || !from.isActive) throw fieldError('fromAccountId', 'Account not found or inactive');
  if (own?.id !== from.id && !auth.permissions.has('account.manage')) {
    throw new ForbiddenError('You can only transfer money out of your own office account');
  }
  if (!input.bankAccountId) throw fieldError('bankAccountId', 'Choose the account receiving the money');
  const to = await tx.bankAccount.findUnique({ where: { id: input.bankAccountId } });
  if (!to || !to.isActive) throw fieldError('bankAccountId', 'Account not found or inactive');
  if (to.id === from.id) throw fieldError('bankAccountId', 'Choose a different account from the sending one');

  const category = await tx.expenseCategory.findFirst({
    where: { kind: 'TRANSFER', isActive: true, children: { none: { isActive: true } } },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
  if (!category)
    throw new BusinessRuleError('No transfer category is set up. Ask an administrator to add one.');
  if (input.expenseDate > todayColombo())
    throw fieldError('expenseDate', 'The transfer date cannot be in the future');
  if (input.currency !== from.currency)
    throw fieldError('currency', `Transfers from this account are in ${from.currency}`);

  let rate: Prisma.Decimal | null = null;
  if (from.currency !== BASE_CURRENCY || to.currency !== from.currency) {
    if (!input.exchangeRate) throw fieldError('exchangeRate', 'Enter the conversion rate (LKR per 1 USD)');
    rate = new Prisma.Decimal(input.exchangeRate);
  }
  let toAmount = convert(input.amount, from.currency, to.currency, rate);
  if (input.toAmount && from.currency !== to.currency) {
    // Accept the receiving bank's figure when it only differs by rounding.
    const given = new Prisma.Decimal(input.toAmount);
    if (given.minus(toAmount).abs().greaterThan('0.01'))
      throw fieldError('toAmount', `Should be ${to.currency} ${toAmount.toFixed(2)} at this rate`);
    toAmount = given;
  }
  return {
    currency: from.currency,
    exchangeRate: rate,
    amountLkr: toLkr(input.amount, from.currency, rate),
    requestType: 'TRANSFER',
    paymentSource: from.type === 'USER' ? 'USER_ACCOUNT' : 'MAIN_ACCOUNT',
    bankAccountId: to.id,
    fromAccountId: from.id,
    toAmount,
    bankCharge: input.bankCharge ? new Prisma.Decimal(input.bankCharge) : null,
    adjustmentDirection: null,
    scope: 'GENERAL',
    projectId: null,
    categoryId: category.id,
    payeeName: to.accountName,
    payeeDetails: `${from.name} (${from.accountNumber}) → ${to.name} (${to.accountNumber})`,
  };
}

/** Validated columns plus the request's lines (every request has at least one). */
async function validateInput(
  tx: Tx,
  auth: AuthContext,
  input: ExpenseInput,
): Promise<{ data: EntryData; lines: LineInput[] }> {
  const { lines, ...data } = await validateEntry(tx, auth, input);
  return {
    data,
    // Everything except a split expense has one line mirroring the header.
    lines: lines ?? [{ projectId: data.projectId, categoryId: data.categoryId, amount: input.amount }],
  };
}

async function validateEntry(
  tx: Tx,
  auth: AuthContext,
  input: ExpenseInput,
): Promise<EntryData & { lines?: LineInput[] }> {
  if (!canRaise(auth, input.requestType))
    throw new ForbiddenError('You are not allowed to raise this request');

  if (input.requestType === 'TOP_UP') {
    const account = await resolveTargetAccount(tx, auth, input.bankAccountId, false);
    const category = await tx.expenseCategory.findFirst({
      where: { kind: 'TOP_UP', isActive: true, children: { none: { isActive: true } } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    if (!category)
      throw new BusinessRuleError('No top-up category is set up. Ask an administrator to add one.');
    // Office accounts are LKR, so a top-up is always the LKR amount the account receives.
    if (input.currency !== BASE_CURRENCY)
      throw fieldError('currency', 'Top-ups are in LKR (the office account currency)');
    return {
      ...currencyData(input, BASE_CURRENCY),
      ...NOT_A_TRANSFER,
      requestType: 'TOP_UP',
      paymentSource: 'MAIN_ACCOUNT',
      bankAccountId: account.id,
      adjustmentDirection: null,
      scope: 'GENERAL',
      projectId: null,
      categoryId: category.id,
      payeeName: account.accountName,
      payeeDetails: `${account.bankName} · ${account.accountNumber}`,
    };
  }

  if (input.requestType === 'ADJUSTMENT') {
    const account = await resolveTargetAccount(tx, auth, input.bankAccountId, true);
    if (!input.adjustmentDirection)
      throw fieldError('adjustmentDirection', 'Choose money out (charge) or money in (interest)');
    const category = await validateCategory(tx, input.categoryId, 'ADJUSTMENT', 'GENERAL');
    if (input.expenseDate > todayColombo())
      throw fieldError('expenseDate', 'The statement date cannot be in the future');
    // An adjustment corrects the account's own statement, so it is in the account's currency.
    if (input.currency !== account.currency)
      throw fieldError('currency', `Adjustments on this account are in ${account.currency}`);
    return {
      ...currencyData(input, account.currency as Currency),
      ...NOT_A_TRANSFER,
      requestType: 'ADJUSTMENT',
      paymentSource: account.type === 'USER' ? 'USER_ACCOUNT' : 'MAIN_ACCOUNT',
      bankAccountId: account.id,
      adjustmentDirection: input.adjustmentDirection,
      scope: 'GENERAL',
      projectId: null,
      categoryId: category.id,
      payeeName: account.bankName,
      payeeDetails: `${account.name} · ${account.accountNumber}`,
    };
  }

  if (input.requestType === 'TRANSFER') return validateTransfer(tx, auth, input);

  if (input.requestType === 'INCOME') {
    // Money received for a project. In the receiving account's currency (USD account → USD + rate).
    if (!input.bankAccountId) throw fieldError('bankAccountId', 'Choose the account that received the money');
    const account = await resolveTargetAccount(tx, auth, input.bankAccountId, true);
    if (!input.projectId) throw fieldError('projectId', 'Select the project the money is for');
    const project = await tx.project.findUnique({ where: { id: input.projectId } });
    if (!project || !project.isActive) throw fieldError('projectId', 'Project not found or inactive');
    const category = await validateCategory(tx, input.categoryId, 'INCOME', 'PROJECT');
    if (input.expenseDate > todayColombo())
      throw fieldError('expenseDate', 'The date received cannot be in the future');
    if (input.currency !== account.currency)
      throw fieldError('currency', `Money received in this account is in ${account.currency}`);
    return {
      ...currencyData(input, account.currency as Currency),
      ...NOT_A_TRANSFER,
      requestType: 'INCOME',
      paymentSource: account.type === 'USER' ? 'USER_ACCOUNT' : 'MAIN_ACCOUNT',
      bankAccountId: account.id,
      adjustmentDirection: null,
      scope: 'PROJECT',
      projectId: project.id,
      categoryId: category.id,
      // "Received from": the project's client unless someone else paid.
      payeeName: input.payeeName?.trim() || project.client?.trim() || project.name,
      payeeDetails: `${account.name} · ${account.accountNumber}`,
    };
  }

  // EXPENSE
  let paymentSource = input.paymentSource;
  let bankAccountId: string | null = null;
  let payFromAccountId: string | null = null;
  if (input.bankAccountId) {
    // Desktop entry: any active account pays. An office account works like the holder's own expense
    // (balance check, the person who raised it records the payment); a company account is paid by Finance.
    if (!auth.permissions.has('expense.create.anyAccount'))
      throw new ForbiddenError('You can only pay from your own office account or the company account');
    const account = await tx.bankAccount.findUnique({ where: { id: input.bankAccountId } });
    if (!account || !account.isActive) throw fieldError('bankAccountId', 'Account not found or inactive');
    if (account.type === 'USER') {
      paymentSource = 'USER_ACCOUNT';
      bankAccountId = account.id;
    } else {
      paymentSource = 'MAIN_ACCOUNT';
      payFromAccountId = account.id;
    }
  } else if (!paymentSource) {
    throw fieldError(
      'paymentSource',
      auth.permissions.has('expense.create.anyAccount')
        ? 'Choose the account that pays'
        : 'Choose which account pays',
    );
  } else if (paymentSource === 'USER_ACCOUNT') {
    const account = await currentAccountOf(tx, auth.user.id);
    if (!account || !account.isActive) {
      throw fieldError(
        'paymentSource',
        'No office account is assigned to you. Choose the company account or ask Finance.',
      );
    }
    bankAccountId = account.id;
  }
  // One expense may be split over several projects and categories. Without `lines`, the header fields
  // are its single line (and errors are reported on them).
  const split = !!input.lines?.length;
  const rawLines = input.lines?.length
    ? input.lines
    : [{ projectId: input.projectId, categoryId: input.categoryId, amount: input.amount, note: null }];
  const at = (i: number, field: string) => (split ? `lines.${i}.${field}` : field);
  const activeProject = new Map<string, boolean>();
  const checkedCategories = new Set<string>();
  const lines: LineInput[] = [];
  let total = new Prisma.Decimal(0);
  for (const [i, l] of rawLines.entries()) {
    let projectId: string | null = null;
    if (input.scope === 'PROJECT') {
      if (!l.projectId) throw fieldError(at(i, 'projectId'), 'Select a project');
      if (!activeProject.has(l.projectId)) {
        const project = await tx.project.findUnique({ where: { id: l.projectId } });
        activeProject.set(l.projectId, !!project && project.isActive);
      }
      if (!activeProject.get(l.projectId))
        throw fieldError(at(i, 'projectId'), 'Project not found or inactive');
      projectId = l.projectId;
    } else if (l.projectId) {
      throw fieldError(at(i, 'projectId'), 'General expenses cannot have a project');
    }
    if (!l.categoryId || !checkedCategories.has(l.categoryId)) {
      const category = await validateCategory(tx, l.categoryId, 'EXPENSE', input.scope, at(i, 'categoryId'));
      checkedCategories.add(category.id);
    }
    total = total.plus(l.amount);
    lines.push({ projectId, categoryId: l.categoryId!, amount: l.amount, note: l.note ?? null });
  }
  if (!total.equals(input.amount)) {
    throw fieldError('amount', `The total must equal the sum of the lines (${total.toFixed(2)})`);
  }
  const first = lines[0]!;
  const payeeName = input.payeeName?.trim() ?? '';
  if (payeeName.length < 2) throw fieldError('payeeName', 'Enter the payee');
  return {
    ...currencyData(input, input.currency),
    ...NOT_A_TRANSFER,
    requestType: 'EXPENSE',
    paymentSource,
    bankAccountId,
    payFromAccountId,
    adjustmentDirection: null,
    scope: input.scope,
    // The first line decides the category-specific approval rule and the {CAT} / {PRJ} reference tokens.
    projectId: first.projectId,
    categoryId: first.categoryId,
    payeeName,
    payeeDetails: input.payeeDetails || null,
    lines,
  };
}

/**
 * Office-account expenses may not exceed the available balance (balance − pending/approved commitments).
 * Office accounts are LKR, so the LKR value is checked (a USD expense uses its rate).
 * Transfers out of an office account are checked the same way, including the bank's fee.
 */
async function assertWithinBalance(
  tx: Tx,
  e: Pick<
    Expense,
    'requestType' | 'paymentSource' | 'bankAccountId' | 'fromAccountId' | 'amountLkr' | 'bankCharge'
  >,
  selfId?: string,
): Promise<void> {
  if (e.requestType === 'TRANSFER') {
    if (e.paymentSource !== 'USER_ACCOUNT' || !e.fromAccountId) return;
    const from = await tx.bankAccount.findUniqueOrThrow({ where: { id: e.fromAccountId } });
    const available = await availableBalance(tx, from, selfId);
    // Office accounts are LKR, so the bank's fee is in LKR too.
    if (e.amountLkr.plus(e.bankCharge ?? 0).greaterThan(available)) {
      throw new BusinessRuleError(
        `The amount${e.bankCharge ? ' and bank charge are' : ' is'} more than the available balance of ${from.name} (${formatLkr(available)}).`,
        { available: available.toFixed(2) },
      );
    }
    return;
  }
  if (e.requestType !== 'EXPENSE' || e.paymentSource !== 'USER_ACCOUNT' || !e.bankAccountId) return;
  const account = await tx.bankAccount.findUniqueOrThrow({ where: { id: e.bankAccountId } });
  const available = await availableBalance(tx, account, selfId);
  if (e.amountLkr.greaterThan(available)) {
    throw new BusinessRuleError(
      `The amount is more than the available balance of the office account ${account.name} (${formatLkr(available)}). Request a top-up first, or pay from the company account.`,
      { available: available.toFixed(2) },
    );
  }
}

function snapshotForAudit(e: Expense, lines?: LineInput[]) {
  return {
    requestType: e.requestType,
    paymentSource: e.paymentSource,
    bankAccountId: e.bankAccountId,
    fromAccountId: e.fromAccountId,
    ...(e.payFromAccountId ? { payFromAccountId: e.payFromAccountId } : {}),
    toAmount: e.toAmount?.toFixed(2) ?? null,
    bankCharge: e.bankCharge?.toFixed(2) ?? null,
    adjustmentDirection: e.adjustmentDirection,
    scope: e.scope,
    projectId: e.projectId,
    categoryId: e.categoryId,
    expenseDate: dateOnly(e.expenseDate),
    amount: e.amount.toFixed(2),
    currency: e.currency,
    exchangeRate: e.exchangeRate?.toFixed(4) ?? null,
    amountLkr: e.amountLkr.toFixed(2),
    description: e.description,
    payeeName: e.payeeName,
    payeeDetails: e.payeeDetails,
    status: e.status,
    ...(lines
      ? {
          lines: lines.map((l) => ({
            projectId: l.projectId,
            categoryId: l.categoryId,
            amount: new Prisma.Decimal(l.amount).toFixed(2),
            note: l.note ?? null,
          })),
        }
      : {}),
  };
}

function assertSubmitter(auth: AuthContext, e: Expense): void {
  if (e.submittedById !== auth.user.id)
    throw new ForbiddenError('Only the person who raised this request can change it');
  if (!canRaise(auth, e.requestType)) throw new ForbiddenError('You are not allowed to raise this request');
}

function assertVersion(e: Expense, version: number): void {
  if (e.version !== version) {
    throw new ConflictError('This expense was changed elsewhere. Refresh and try again.', {
      currentVersion: e.version,
    });
  }
}

/** Bumps the version only if it still matches (optimistic concurrency). */
async function bumpVersion(
  tx: Tx,
  e: Expense,
  data: Prisma.ExpenseUpdateManyMutationInput & { projectId?: string | null; categoryId?: string },
) {
  const r = await tx.expense.updateMany({
    where: { id: e.id, version: e.version },
    data: { ...data, version: { increment: 1 } },
  });
  if (r.count !== 1) throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
  return tx.expense.findUniqueOrThrow({ where: { id: e.id } });
}

// ───────────── Commands ─────────────

async function submitInTx(tx: Tx, auth: AuthContext, e: Expense): Promise<Expense> {
  if (e.status !== 'DRAFT' && e.status !== 'RETURNED')
    throw new BusinessRuleError('Only drafts or returned expenses can be submitted');
  await assertWithinBalance(tx, e, e.id);
  if (e.requestType === 'ADJUSTMENT' || e.requestType === 'TRANSFER' || e.requestType === 'INCOME') {
    const proofs = await tx.file.count({
      where: { ownerType: EXPENSE_OWNER, ownerId: e.id, status: 'READY' },
    });
    if (proofs === 0) {
      const what = { ADJUSTMENT: 'adjustment', TRANSFER: 'transfer', INCOME: 'income' }[e.requestType];
      throw new BusinessRuleError(
        `Attach proof (bank statement or bank advice) before submitting the ${what}`,
      );
    }
  }
  if (e.requestType === 'EXPENSE') {
    // Anything except a part photo counts as a receipt/slip (same rule as the form).
    const receipts = await tx.file.count({
      where: { ownerType: EXPENSE_OWNER, ownerId: e.id, status: 'READY', kind: { not: 'PRODUCT_PHOTO' } },
    });
    if (receipts === 0)
      throw new BusinessRuleError('Attach at least one receipt or slip before submitting the expense');
  }
  const { ruleId, cycle, startLevel } = await snapshotSteps(tx, e);
  const updated = await bumpVersion(tx, e, {
    status: 'PENDING_APPROVAL',
    submittedAt: new Date(),
    approvalRuleId: ruleId,
    currentCycle: cycle,
    currentLevel: startLevel,
  });
  await recordAudit(tx, {
    ...actorFrom(auth),
    action: e.status === 'RETURNED' ? 'expense.resubmitted' : 'expense.submitted',
    entityType: 'Expense',
    entityId: e.id,
    before: { status: e.status },
    after: { status: updated.status, cycle, approvalRuleId: ruleId },
  });
  return updated;
}

export async function create(auth: AuthContext, input: ExpenseInput & { submit: boolean }) {
  const e = await withTx(async (tx) => {
    const { data, lines } = await validateInput(tx, auth, input);
    const amount = new Prisma.Decimal(input.amount);
    await assertWithinBalance(tx, data);
    const row = await tx.expense.create({
      data: {
        ...data,
        expenseDate: new Date(`${input.expenseDate}T00:00:00Z`),
        amount,
        description: input.description,
        submittedById: auth.user.id,
      },
    });
    await syncLines(tx, row.id, buildLines(lines, data.currency, data.exchangeRate, data.amountLkr));
    await syncAttachments(tx, {
      ownerType: EXPENSE_OWNER,
      ownerId: row.id,
      fileIds: input.fileIds,
      uploaderId: auth.user.id,
      kinds: [...EXPENSE_FILE_KINDS],
    });
    await recordAudit(tx, {
      ...actorFrom(auth),
      action: 'expense.created',
      entityType: 'Expense',
      entityId: row.id,
      after: snapshotForAudit(row, lines),
    });
    return input.submit ? submitInTx(tx, auth, row) : row;
  });
  if (e.status === 'PENDING_APPROVAL')
    events.emit('expense.submitted', { expenseId: e.id, actorId: auth.user.id });
  return getDetail(auth, e.id);
}

export async function update(auth: AuthContext, id: string, input: ExpenseInput & { version: number }) {
  await withTx(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id } });
    if (!e) throw new NotFoundError('Expense not found');
    assertSubmitter(auth, e);
    if (e.status !== 'DRAFT' && e.status !== 'RETURNED')
      throw new BusinessRuleError('Only drafts or returned expenses can be edited');
    assertVersion(e, input.version);
    if (input.requestType !== e.requestType) {
      throw new BusinessRuleError(
        'The request type cannot be changed. Withdraw this one and raise a new request.',
      );
    }
    const { data, lines } = await validateInput(tx, auth, input);
    const amount = new Prisma.Decimal(input.amount);
    await assertWithinBalance(tx, data, e.id);
    const linesBefore = await tx.expenseLine.findMany({
      where: { expenseId: id },
      orderBy: { lineNo: 'asc' },
    });
    const updated = await bumpVersion(tx, e, {
      ...data,
      expenseDate: new Date(`${input.expenseDate}T00:00:00Z`),
      amount,
      description: input.description,
    });
    await syncLines(tx, id, buildLines(lines, data.currency, data.exchangeRate, data.amountLkr));
    await syncAttachments(tx, {
      ownerType: EXPENSE_OWNER,
      ownerId: id,
      fileIds: input.fileIds,
      uploaderId: auth.user.id,
      kinds: [...EXPENSE_FILE_KINDS],
    });
    await recordAudit(tx, {
      ...actorFrom(auth),
      action: 'expense.updated',
      entityType: 'Expense',
      entityId: id,
      before: snapshotForAudit(e, linesBefore),
      after: snapshotForAudit(updated, lines),
    });
  });
  return getDetail(auth, id);
}

export async function submit(auth: AuthContext, id: string, version: number) {
  await withTx(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id } });
    if (!e) throw new NotFoundError('Expense not found');
    assertSubmitter(auth, e);
    assertVersion(e, version);
    await submitInTx(tx, auth, e);
  });
  events.emit('expense.submitted', { expenseId: id, actorId: auth.user.id });
  return getDetail(auth, id);
}

/** Submitter withdraws a DRAFT or RETURNED expense (status CANCELLED; nothing is deleted). */
export async function discard(auth: AuthContext, id: string, version: number) {
  await withTx(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id } });
    if (!e) throw new NotFoundError('Expense not found');
    assertSubmitter(auth, e);
    if (e.status !== 'DRAFT' && e.status !== 'RETURNED')
      throw new BusinessRuleError('Only drafts or returned expenses can be withdrawn');
    assertVersion(e, version);
    await bumpVersion(tx, e, {
      status: 'CANCELLED',
      cancelledAt: new Date(),
      cancelReason: 'Withdrawn by submitter',
    });
    await recordAudit(tx, {
      ...actorFrom(auth),
      action: 'expense.withdrawn',
      entityType: 'Expense',
      entityId: id,
      before: { status: e.status },
      after: { status: 'CANCELLED' },
    });
  });
  return getDetail(auth, id);
}

/** Cancel an APPROVED (not yet paid) expense. Its reference number is kept and never reused. */
export async function cancelApproved(auth: AuthContext, id: string, version: number, reason: string) {
  await withTx(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id } });
    if (!e) throw new NotFoundError('Expense not found');
    if (e.status !== 'APPROVED')
      throw new BusinessRuleError('Only approved expenses that are not yet paid can be cancelled');
    assertVersion(e, version);
    await bumpVersion(tx, e, { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason });
    await recordAudit(tx, {
      ...actorFrom(auth),
      action: 'expense.cancelled',
      entityType: 'Expense',
      entityId: id,
      before: { status: e.status, referenceNo: e.referenceNo },
      after: { status: 'CANCELLED', referenceNo: e.referenceNo },
      comment: reason,
    });
  });
  events.emit('expense.cancelled', { expenseId: id, actorId: auth.user.id, reason });
  return getDetail(auth, id);
}

export async function approvalAction(
  auth: AuthContext,
  id: string,
  action: ApprovalAction,
  version: number,
  comment?: string,
) {
  if ((action === 'reject' || action === 'return') && (!comment || comment.trim().length === 0)) {
    throw new ValidationError('A comment is required', {
      body: { formErrors: [], fieldErrors: { comment: ['A comment is required'] } },
    });
  }
  const result = await prisma.$transaction(
    (tx) =>
      act(tx, {
        expenseId: id,
        action,
        comment,
        version,
        actor: { ...actorFrom(auth), actorId: auth.user.id },
        hasApprovePermission: auth.permissions.has('expense.approve'),
      }),
    { timeout: 20_000 },
  );
  const base = { expenseId: id, actorId: auth.user.id };
  if (action === 'approve') {
    if (result.finalApproval && result.referenceNo)
      events.emit('expense.approved', { ...base, referenceNo: result.referenceNo });
    else events.emit('expense.stepApproved', { ...base, levelNo: result.levelNo });
  } else if (action === 'reject') {
    events.emit('expense.rejected', { ...base, comment: comment ?? '' });
  } else {
    events.emit('expense.returned', { ...base, comment: comment ?? '' });
  }
  return getDetail(auth, id);
}

/**
 * Who records the payment: the submitter for expenses paid from their office account (Finance may also do it);
 * Finance for company-account expenses and top-ups. Adjustments, transfers and income are posted on approval and never paid.
 */
export function canPay(
  auth: AuthContext,
  e: Pick<Expense, 'requestType' | 'paymentSource' | 'submittedById'>,
): boolean {
  if (e.requestType === 'ADJUSTMENT' || e.requestType === 'TRANSFER' || e.requestType === 'INCOME')
    return false;
  if (auth.permissions.has('expense.payment.record')) return true;
  return (
    e.requestType === 'EXPENSE' &&
    e.paymentSource === 'USER_ACCOUNT' &&
    e.submittedById === auth.user.id &&
    (auth.permissions.has('expense.create') || auth.permissions.has('expense.create.anyAccount'))
  );
}

// ───────────── Queries ─────────────

function buildWhere(q: Partial<ListQuery>): Prisma.ExpenseWhereInput {
  const and: Prisma.ExpenseWhereInput[] = [];
  if (q.status?.length) and.push({ status: { in: q.status as ExpenseStatus[] } });
  if (q.requestType) and.push({ requestType: q.requestType });
  if (q.paymentSource) and.push({ paymentSource: q.paymentSource });
  if (q.bankAccountId)
    and.push({ OR: [{ bankAccountId: q.bankAccountId }, { fromAccountId: q.bankAccountId }] });
  if (q.scope) and.push({ scope: q.scope });
  // A split expense matches when any of its lines does.
  if (q.projectId) and.push({ lines: { some: { projectId: q.projectId } } });
  if (q.categoryId) {
    and.push({
      lines: {
        some: { OR: [{ categoryId: q.categoryId }, { category: { parentId: q.categoryId } }] },
      },
    });
  }
  if (q.submittedById) and.push({ submittedById: q.submittedById });
  if (q.from) and.push({ expenseDate: { gte: new Date(`${q.from}T00:00:00Z`) } });
  if (q.to) and.push({ expenseDate: { lte: new Date(`${q.to}T00:00:00Z`) } });
  // Amount filters are in LKR so USD requests compare fairly.
  if (q.minAmount) and.push({ amountLkr: { gte: new Prisma.Decimal(q.minAmount) } });
  if (q.maxAmount) and.push({ amountLkr: { lte: new Prisma.Decimal(q.maxAmount) } });
  if (q.q) {
    and.push({
      OR: [
        { referenceNo: { contains: q.q, mode: 'insensitive' } },
        { payeeName: { contains: q.q, mode: 'insensitive' } },
        { description: { contains: q.q, mode: 'insensitive' } },
      ],
    });
  }
  return and.length ? { AND: and } : {};
}

const NULLABLE_SORT = new Set(['submittedAt', 'approvedAt', 'referenceNo']);

export async function list(q: ListQuery, restrictToUserId?: string) {
  const where = buildWhere(restrictToUserId ? { ...q, submittedById: restrictToUserId } : q);
  const [rows, total] = await Promise.all([
    prisma.expense.findMany({
      where,
      include: summaryInclude,
      orderBy: [
        NULLABLE_SORT.has(q.sort.field)
          ? { [q.sort.field]: { sort: q.sort.dir, nulls: 'last' } }
          : { [q.sort.field === 'amount' ? 'amountLkr' : q.sort.field]: q.sort.dir },
        { id: 'asc' },
      ],
      ...skipTake(q.page, q.pageSize),
    }),
    prisma.expense.count({ where }),
  ]);
  return { rows: await toSummaries(rows), total };
}

/** Counts and totals of the caller's own expenses by status (mobile home). */
export async function mySummary(userId: string) {
  const groups = await prisma.expense.groupBy({
    by: ['status'],
    where: { submittedById: userId },
    _count: { _all: true },
    _sum: { amountLkr: true },
  });
  return groups.map((g) => ({
    status: g.status,
    count: g._count._all,
    total: (g._sum.amountLkr ?? new Prisma.Decimal(0)).toFixed(2),
  }));
}

/** Expenses where the caller is an eligible approver at the current level. */
export async function pendingForApprover(auth: AuthContext) {
  if (!auth.permissions.has('expense.approve')) return [];
  const myRoles = await prisma.userRole.findMany({
    where: { userId: auth.user.id, role: { isActive: true } },
    select: { roleId: true },
  });
  const roleIds = myRoles.map((r) => r.roleId);
  const candidates = await prisma.expense.findMany({
    where: {
      status: 'PENDING_APPROVAL',
      submittedById: { not: auth.user.id },
      steps: { some: { status: 'PENDING', OR: [{ userId: auth.user.id }, { roleId: { in: roleIds } }] } },
    },
    include: { ...summaryInclude, steps: true },
    orderBy: { submittedAt: 'asc' },
  });
  const mine = candidates.filter((e) => {
    const step = e.steps.find((s) => s.cycle === e.currentCycle && s.levelNo === e.currentLevel);
    if (!step || step.status !== 'PENDING') return false;
    return step.approverType === 'USER'
      ? step.userId === auth.user.id
      : !!step.roleId && roleIds.includes(step.roleId);
  });
  return toSummaries(mine);
}

export async function getDetail(auth: AuthContext, id: string) {
  const e = await prisma.expense.findUnique({
    where: { id },
    include: {
      ...summaryInclude,
      lines: {
        orderBy: { lineNo: 'asc' },
        include: {
          project: { select: { id: true, code: true, name: true } },
          category: { select: { id: true, code: true, name: true, parent: { select: { name: true } } } },
        },
      },
      bankCharges: {
        select: { id: true, referenceNo: true, amount: true, currency: true },
        orderBy: { createdAt: 'asc' },
      },
      parent: { select: { id: true, referenceNo: true } },
      steps: { orderBy: [{ cycle: 'asc' }, { levelNo: 'asc' }] },
      payment: { include: { bankAccount: accountRefSelect } },
    },
  });
  // 404 (not 403) so IDs of other people's expenses are not confirmed.
  if (!e || !(await canViewExpense(auth, e))) throw new NotFoundError('Expense not found');

  const [summary] = await toSummaries([e]);
  const audits = await prisma.auditLog.findMany({
    where: { entityType: 'Expense', entityId: id },
    orderBy: { createdAt: 'asc' },
  });
  const users = await userRefs([
    ...e.steps.map((s) => s.actedById),
    ...audits.map((a) => a.actorId),
    e.payment?.recordedById,
  ]);
  const attachments = await listForOwner(prisma, EXPENSE_OWNER, id);

  const isSubmitter = e.submittedById === auth.user.id && canRaise(auth, e.requestType);
  const editable = isSubmitter && (e.status === 'DRAFT' || e.status === 'RETURNED');
  let canApprove = false;
  if (e.status === 'PENDING_APPROVAL' && e.currentLevel !== null && auth.permissions.has('expense.approve')) {
    const step = e.steps.find((s) => s.cycle === e.currentCycle && s.levelNo === e.currentLevel);
    canApprove = !!step && (await isEligible(prisma, step, e.submittedById, auth.user.id));
  }

  return {
    ...summary!,
    payeeDetails: e.payeeDetails,
    cancelledAt: e.cancelledAt,
    cancelReason: e.cancelReason,
    currentCycle: e.currentCycle,
    lines: e.lines.map((l) => ({
      lineNo: l.lineNo,
      project: l.project,
      category: {
        id: l.category.id,
        code: l.category.code,
        name: l.category.name,
        parentName: l.category.parent?.name ?? null,
      },
      amount: l.amount.toFixed(2),
      amountLkr: l.amountLkr.toFixed(2),
      note: l.note,
    })),
    // Only until the transfer is posted; after that the posted charge is in `bankCharges`.
    bankCharge: e.status === 'PAID' ? null : (e.bankCharge?.toFixed(2) ?? null),
    bankCharges: e.bankCharges.map((c) => ({
      id: c.id,
      referenceNo: c.referenceNo,
      amount: c.amount.toFixed(2),
      currency: c.currency,
    })),
    parent: e.parent,
    attachments,
    steps: e.steps.map((s) => ({
      id: s.id,
      cycle: s.cycle,
      levelNo: s.levelNo,
      label: s.label,
      approverType: s.approverType,
      roleId: s.roleId,
      userId: s.userId,
      status: s.status,
      actedBy: s.actedById ? (users.get(s.actedById) ?? null) : null,
      actedAt: s.actedAt,
      comment: s.comment,
    })),
    payment: e.payment
      ? {
          id: e.payment.id,
          paidAt: e.payment.paidAt,
          bankName: e.payment.bankName,
          accountRef: e.payment.accountRef,
          slipOrTxnNo: e.payment.slipOrTxnNo,
          amount: e.payment.amount.toFixed(2),
          currency: e.payment.currency,
          exchangeRate: e.payment.exchangeRate?.toFixed(4) ?? null,
          amountLkr: e.payment.amountLkr.toFixed(2),
          slipFileId: e.payment.slipFileId,
          bankAccount: accountRef(e.payment.bankAccount),
          recordedBy: users.get(e.payment.recordedById) ?? {
            id: e.payment.recordedById,
            fullName: 'Unknown',
          },
          createdAt: e.payment.createdAt,
        }
      : null,
    timeline: audits.map((a) => ({
      id: a.id,
      action: a.action,
      actor: a.actorId ? (users.get(a.actorId) ?? null) : null,
      comment: a.comment,
      details: a.after,
      createdAt: a.createdAt,
    })),
    can: {
      edit: editable,
      submit: editable,
      discard: editable,
      approve: canApprove,
      cancel: e.status === 'APPROVED' && auth.permissions.has('expense.cancel'),
      pay: e.status === 'APPROVED' && canPay(auth, e),
    },
  };
}
