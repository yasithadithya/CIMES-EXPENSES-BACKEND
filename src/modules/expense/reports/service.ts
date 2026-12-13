import { Prisma, type ExpenseStatus } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { POSTED_ON_OWN_ACCOUNT, isPartPayment } from '../accounts/service';
import { BASE_CURRENCY } from '../currency';
import { lineLabels } from '../expenses/lines';
import { pendingForApprover } from '../expenses/service';

export const SPEND_STATUSES: ExpenseStatus[] = ['APPROVED', 'PARTIALLY_PAID', 'PAID'];
/** Approved and something is still to pay. */
const UNPAID_STATUSES: ExpenseStatus[] = ['APPROVED', 'PARTIALLY_PAID'];

/**
 * Company spend = expenses (from any account) + debit adjustments (bank charges).
 * Top-ups only move money between company accounts, so they are left out (otherwise an office-account
 * expense would be counted twice: once as the expense, once as the top-up that funded it).
 * Credit adjustments (interest) are reported separately (see adjustments()), and so is project income
 * (see income() and projectSummary()). Automatic bank charges are debit adjustments, so they are spend.
 */
export const SPEND_WHERE: Prisma.ExpenseWhereInput = {
  OR: [{ requestType: 'EXPENSE' }, { requestType: 'ADJUSTMENT', adjustmentDirection: 'DEBIT' }],
};

export interface ReportFilters {
  from?: string;
  to?: string;
  /** Which date the range applies to. */
  dateBasis: 'expenseDate' | 'approvedAt' | 'paidAt';
  status?: ExpenseStatus[];
  projectId?: string;
  categoryId?: string;
  /** Spend reports always stay within SPEND_WHERE; this narrows further (e.g. only bank charges). */
  requestType?: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME';
  paymentSource?: 'USER_ACCOUNT' | 'MAIN_ACCOUNT';
  bankAccountId?: string;
  scope?: 'PROJECT' | 'GENERAL';
  submittedById?: string;
  /** Adjustments report: DEBIT = bank charges (money out), CREDIT = interest and credits (money in). */
  direction?: 'DEBIT' | 'CREDIT';
  /** Bank reports: office (USER) or company (COMPANY) accounts only. */
  accountType?: 'USER' | 'COMPANY';
}

const ZERO = new Prisma.Decimal(0);
const money = (d: Prisma.Decimal | null | undefined) => (d ?? ZERO).toFixed(2);

/** Colombo-day boundaries as UTC instants (for timestamp columns). */
function colomboStart(date: string): Date {
  return new Date(`${date}T00:00:00+05:30`);
}
function colomboEnd(date: string): Date {
  return new Date(`${date}T23:59:59.999+05:30`);
}

export function buildWhere(
  f: ReportFilters,
  defaultStatuses?: ExpenseStatus[],
  spendOnly = false,
): Prisma.ExpenseWhereInput {
  const and: Prisma.ExpenseWhereInput[] = [];
  // Always, so that filtering by "Adjustment" never counts interest (credit adjustments) as spend.
  if (spendOnly) and.push(SPEND_WHERE);
  if (f.paymentSource) and.push({ paymentSource: f.paymentSource });
  // The request's own account (office account, top-up target, adjusted account) or the account it was paid from
  // (company-account expenses and top-ups have the paying company account only on the payment; a split
  // expense may have been paid from several accounts).
  if (f.bankAccountId)
    and.push({
      OR: [{ bankAccountId: f.bankAccountId }, { payments: { some: { bankAccountId: f.bankAccountId } } }],
    });
  const statuses = f.status?.length ? f.status : defaultStatuses;
  if (statuses?.length) and.push({ status: { in: statuses } });
  if (f.from || f.to) {
    if (f.dateBasis === 'expenseDate') {
      and.push({
        expenseDate: {
          ...(f.from ? { gte: new Date(`${f.from}T00:00:00Z`) } : {}),
          ...(f.to ? { lte: new Date(`${f.to}T00:00:00Z`) } : {}),
        },
      });
    } else {
      and.push({
        [f.dateBasis]: {
          ...(f.from ? { gte: colomboStart(f.from) } : {}),
          ...(f.to ? { lte: colomboEnd(f.to) } : {}),
        },
      });
    }
  }
  // A split expense matches when any of its lines does (see lineFilter for line-level totals).
  if (f.projectId) and.push({ lines: { some: { projectId: f.projectId } } });
  if (f.categoryId) and.push({ lines: { some: categoryLineFilter(f.categoryId) } });
  if (f.requestType) and.push({ requestType: f.requestType });
  if (f.scope) and.push({ scope: f.scope });
  if (f.submittedById) and.push({ submittedById: f.submittedById });
  return and.length ? { AND: and } : {};
}

/** The filters in words (project code, category and account names), for the heading of an exported report. */
export async function describeFilters(f: ReportFilters): Promise<string[]> {
  const [project, category, account] = await Promise.all([
    f.projectId ? prisma.project.findUnique({ where: { id: f.projectId }, select: { code: true, name: true } }) : null,
    f.categoryId ? prisma.expenseCategory.findUnique({ where: { id: f.categoryId }, select: { name: true } }) : null,
    f.bankAccountId
      ? prisma.bankAccount.findUnique({ where: { id: f.bankAccountId }, select: { name: true, accountNumber: true } })
      : null,
  ]);
  const parts: string[] = [];
  if (project) parts.push(`Project: ${project.code} ${project.name}`);
  if (category) parts.push(`Category: ${category.name}`);
  if (account) parts.push(`Account: ${account.name} (${account.accountNumber})`);
  if (f.paymentSource) parts.push(`Paid from: ${f.paymentSource === 'USER_ACCOUNT' ? 'office accounts' : 'company accounts'}`);
  if (f.scope) parts.push(`Charged to: ${f.scope === 'PROJECT' ? 'a project' : 'general'}`);
  if (f.accountType) parts.push(`Accounts: ${f.accountType === 'USER' ? 'office' : 'company'}`);
  return parts.length ? [parts.join(' · ')] : [];
}

// ───────────── Breakdown (one row per expense under each total) ─────────────

/** One expense (or, for category and project totals, the part of a split expense on that line). */
export interface SpendItem {
  id: string;
  referenceNo: string | null;
  expenseDate: string;
  approvedAt: Date | null;
  paidAt: Date | null;
  payeeName: string;
  description: string;
  submittedBy: string;
  /** Project code(s) */
  project: string | null;
  category: string;
  requestType: string;
  status: ExpenseStatus;
  currency: string;
  /** In the request currency (the line's share for a split expense) */
  amount: string;
  amountLkr: string;
  /** Only a part of a request split over several projects or categories */
  split: boolean;
}

export interface BreakdownOptions {
  /** Add each expense under its total. */
  items?: boolean;
}

const byDateThenRef = (a: SpendItem, b: SpendItem) =>
  a.expenseDate.localeCompare(b.expenseDate) || (a.referenceNo ?? '').localeCompare(b.referenceNo ?? '');

function groupItems<T extends SpendItem>(entries: { key: string; item: T }[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const { key, item } of entries) map.set(key, [...(map.get(key) ?? []), item]);
  for (const list of map.values()) list.sort(byDateThenRef);
  return map;
}

/** The matching request lines, one item each, with the key of the category or project they count under. */
async function spendLineItems(f: ReportFilters) {
  const lines = await prisma.expenseLine.findMany({
    where: lineWhere(f, buildWhere(f, SPEND_STATUSES, true)),
    include: {
      project: { select: { code: true } },
      category: { select: { name: true, parentId: true } },
      expense: {
        select: {
          id: true,
          referenceNo: true,
          expenseDate: true,
          approvedAt: true,
          paidAt: true,
          payeeName: true,
          description: true,
          submittedById: true,
          requestType: true,
          status: true,
          currency: true,
          _count: { select: { lines: true } },
        },
      },
    },
  });
  const names = await submitterNames(lines.map((l) => l.expense.submittedById));
  return lines.map((l) => {
    const e = l.expense;
    return {
      projectId: l.projectId,
      categoryId: l.categoryId,
      topCategoryId: l.category.parentId ?? l.categoryId,
      item: {
        id: e.id,
        referenceNo: e.referenceNo,
        expenseDate: e.expenseDate.toISOString().slice(0, 10),
        approvedAt: e.approvedAt,
        paidAt: e.paidAt,
        payeeName: e.payeeName,
        description: l.note ? `${e.description} · ${l.note}` : e.description,
        submittedBy: names.get(e.submittedById) ?? 'Unknown',
        project: l.project?.code ?? null,
        category: l.category.name,
        requestType: e.requestType,
        status: e.status,
        currency: e.currency,
        amount: l.amount.toFixed(2),
        amountLkr: l.amountLkr.toFixed(2),
        split: e._count.lines > 1,
      } satisfies SpendItem,
    };
  });
}

/** Whole requests matching the filters, one item each (for the per-person and per-status totals). */
async function spendExpenseItems(where: Prisma.ExpenseWhereInput) {
  const rows = await prisma.expense.findMany({
    where,
    include: {
      project: { select: { code: true } },
      category: { select: { name: true } },
      lines: lineLabelInclude,
    },
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  return rows.map((r) => ({
    submittedById: r.submittedById,
    status: r.status,
    item: {
      id: r.id,
      referenceNo: r.referenceNo,
      expenseDate: r.expenseDate.toISOString().slice(0, 10),
      approvedAt: r.approvedAt,
      paidAt: r.paidAt,
      payeeName: r.payeeName,
      description: r.description,
      submittedBy: names.get(r.submittedById) ?? 'Unknown',
      ...lineLabels(r.lines, r),
      requestType: r.requestType,
      status: r.status,
      currency: r.currency,
      amount: r.amount.toFixed(2),
      amountLkr: r.amountLkr.toFixed(2),
      split: r.lines.length > 1,
    } satisfies SpendItem,
  }));
}

export async function byUser(f: ReportFilters, opts: BreakdownOptions = {}) {
  const groups = await prisma.expense.groupBy({
    by: ['submittedById'],
    where: buildWhere(f, SPEND_STATUSES, true),
    _count: { _all: true },
    _sum: { amountLkr: true },
  });
  const users = await prisma.user.findMany({
    where: { id: { in: groups.map((g) => g.submittedById) } },
    select: { id: true, fullName: true, username: true },
  });
  const map = new Map(users.map((u) => [u.id, u]));
  const items = opts.items
    ? groupItems(
        (await spendExpenseItems(buildWhere(f, SPEND_STATUSES, true))).map((x) => ({
          key: x.submittedById,
          item: x.item,
        })),
      )
    : null;
  return groups
    .map((g) => ({
      userId: g.submittedById,
      fullName: map.get(g.submittedById)?.fullName ?? 'Unknown',
      username: map.get(g.submittedById)?.username ?? '',
      count: g._count._all,
      total: money(g._sum.amountLkr),
      ...(items ? { items: items.get(g.submittedById) ?? [] } : {}),
    }))
    .sort((a, b) => Number(b.total) - Number(a.total));
}

function categoryLineFilter(categoryId: string): Prisma.ExpenseLineWhereInput {
  return { OR: [{ categoryId }, { category: { parentId: categoryId } }] };
}

/** Lines of the matching requests, narrowed to the project / category asked for (a split expense counts only those lines). */
function lineWhere(f: ReportFilters, expense: Prisma.ExpenseWhereInput): Prisma.ExpenseLineWhereInput {
  return {
    expense,
    ...(f.projectId ? { projectId: f.projectId } : {}),
    ...(f.categoryId ? categoryLineFilter(f.categoryId) : {}),
  };
}

/** Spend by project, from the request lines (a split expense is shared out over its projects). */
export async function byProject(f: ReportFilters, opts: BreakdownOptions = {}) {
  // Grouped per request too, so "count" is the number of requests (not lines) on the project.
  const groups = await prisma.expenseLine.groupBy({
    by: ['projectId', 'expenseId'],
    where: lineWhere(f, buildWhere(f, SPEND_STATUSES, true)),
    _sum: { amountLkr: true },
  });
  const totals = new Map<string | null, { count: number; total: Prisma.Decimal }>();
  for (const g of groups) {
    const t = totals.get(g.projectId) ?? { count: 0, total: ZERO };
    totals.set(g.projectId, { count: t.count + 1, total: t.total.plus(g._sum.amountLkr ?? ZERO) });
  }
  const ids = [...totals.keys()].filter((x): x is string => !!x);
  const projects = await prisma.project.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, name: true, client: true },
  });
  const map = new Map(projects.map((p) => [p.id, p]));
  const items = opts.items
    ? groupItems((await spendLineItems(f)).map((x) => ({ key: x.projectId ?? '', item: x.item })))
    : null;
  return [...totals.entries()]
    .map(([projectId, t]) => {
      const p = projectId ? map.get(projectId) : null;
      return {
        projectId,
        code: p?.code ?? 'GENERAL',
        name: p?.name ?? 'General (no project)',
        client: p?.client ?? null,
        count: t.count,
        total: money(t.total),
        ...(items ? { items: items.get(projectId ?? '') ?? [] } : {}),
      };
    })
    .sort((a, b) => Number(b.total) - Number(a.total));
}

/** Category totals with sub-categories rolled up into their parent, from the request lines. */
export async function byCategory(f: ReportFilters, opts: BreakdownOptions = {}) {
  // Grouped per request too, so counts are requests (not lines).
  const groups = await prisma.expenseLine.groupBy({
    by: ['categoryId', 'expenseId'],
    where: lineWhere(f, buildWhere(f, SPEND_STATUSES, true)),
    _sum: { amountLkr: true },
  });
  const cats = await prisma.expenseCategory.findMany({
    select: { id: true, code: true, name: true, parentId: true },
  });
  const catMap = new Map(cats.map((c) => [c.id, c]));
  interface Node {
    categoryId: string;
    code: string;
    name: string;
    /** Requests under this category, including its sub-categories (one split over two of them counts once). */
    requests: Set<string>;
    total: Prisma.Decimal;
    children: Map<string, { categoryId: string; code: string; name: string; count: number; total: Prisma.Decimal }>;
  }
  const top = new Map<string, Node>();
  const ensureTop = (id: string): Node => {
    let n = top.get(id);
    if (!n) {
      const c = catMap.get(id);
      n = {
        categoryId: id,
        code: c?.code ?? '?',
        name: c?.name ?? 'Unknown',
        requests: new Set(),
        total: ZERO,
        children: new Map(),
      };
      top.set(id, n);
    }
    return n;
  };
  for (const g of groups) {
    const c = catMap.get(g.categoryId);
    const sum = g._sum.amountLkr ?? ZERO;
    const node = ensureTop(c?.parentId ?? g.categoryId);
    node.requests.add(g.expenseId);
    node.total = node.total.plus(sum);
    if (c?.parentId) {
      const child = node.children.get(c.id) ?? { categoryId: c.id, code: c.code, name: c.name, count: 0, total: ZERO };
      node.children.set(c.id, { ...child, count: child.count + 1, total: child.total.plus(sum) });
    }
  }
  // Each line under its top-level category; the item's category is the sub-category it was booked to.
  const items = opts.items
    ? groupItems((await spendLineItems(f)).map((x) => ({ key: x.topCategoryId, item: x.item })))
    : null;
  return [...top.values()]
    .map((n) => ({
      categoryId: n.categoryId,
      code: n.code,
      name: n.name,
      count: n.requests.size,
      total: money(n.total),
      children: [...n.children.values()]
        .map((ch) => ({ ...ch, total: money(ch.total) }))
        .sort((a, b) => Number(b.total) - Number(a.total)),
      ...(items ? { items: items.get(n.categoryId) ?? [] } : {}),
    }))
    .sort((a, b) => Number(b.total) - Number(a.total));
}

export async function byStatus(f: ReportFilters, opts: BreakdownOptions = {}) {
  const where = buildWhere({ ...f, status: undefined }, undefined, true);
  const groups = await prisma.expense.groupBy({
    by: ['status'],
    where,
    _count: { _all: true },
    _sum: { amountLkr: true },
  });
  const items = opts.items
    ? groupItems((await spendExpenseItems(where)).map((x) => ({ key: x.status, item: x.item })))
    : null;
  return groups.map((g) => ({
    status: g.status,
    count: g._count._all,
    total: money(g._sum.amountLkr),
    ...(items ? { items: items.get(g.status) ?? [] } : {}),
  }));
}

function stats(hours: number[]) {
  if (hours.length === 0) return { count: 0, avgHours: null, medianHours: null, p90Hours: null };
  const s = [...hours].sort((a, b) => a - b);
  const pick = (q: number) => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!;
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    count: s.length,
    avgHours: round(s.reduce((a, b) => a + b, 0) / s.length),
    medianHours: round(pick(0.5)),
    p90Hours: round(pick(0.9)),
  };
}

/** Approval turnaround: final submission → approval, plus per-level time (previous action → this action). */
export async function turnaround(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: {
      AND: [
        buildWhere(
          { ...f, dateBasis: f.dateBasis === 'expenseDate' ? 'approvedAt' : f.dateBasis },
          SPEND_STATUSES,
        ),
        { approvedAt: { not: null } },
      ],
    },
    include: { steps: { orderBy: { levelNo: 'asc' } } },
  });
  const overall: number[] = [];
  const perLevel = new Map<string, number[]>();
  for (const e of rows) {
    if (!e.submittedAt || !e.approvedAt) continue;
    overall.push((e.approvedAt.getTime() - e.submittedAt.getTime()) / 3_600_000);
    let prev = e.submittedAt;
    for (const s of e.steps.filter((x) => x.cycle === e.currentCycle && x.actedAt)) {
      const h = (s.actedAt!.getTime() - prev.getTime()) / 3_600_000;
      const key = `${s.levelNo}. ${s.label}`;
      perLevel.set(key, [...(perLevel.get(key) ?? []), h]);
      prev = s.actedAt!;
    }
  }
  return {
    overall: stats(overall),
    byLevel: [...perLevel.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([level, hs]) => ({ level, ...stats(hs) })),
  };
}

/** Lines for the "P001, P002" / "Materials +2" labels of split requests. */
const lineLabelInclude = {
  orderBy: { lineNo: 'asc' },
  select: { project: { select: { code: true } }, category: { select: { name: true } } },
} as const;

const listInclude = {
  project: { select: { code: true, name: true } },
  bankAccount: { select: { name: true, accountNumber: true } },
  category: { select: { code: true, name: true } },
  lines: lineLabelInclude,
} as const;

async function submitterNames(ids: string[]) {
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, fullName: true },
  });
  return new Map(users.map((u) => [u.id, u.fullName]));
}

/**
 * Approved but not yet (fully) paid, oldest first, with age in days and what is still to pay.
 * financeQueue: everything Finance may pay: every approved expense (office or company account; Finance can
 * pay from any account) and top-ups.
 */
export async function unpaid(f: ReportFilters, opts: { financeQueue?: boolean } = {}) {
  const queue: Prisma.ExpenseWhereInput = opts.financeQueue
    ? { requestType: { in: ['EXPENSE', 'TOP_UP'] } }
    : {};
  const rows = await prisma.expense.findMany({
    where: {
      AND: [
        buildWhere({
          ...f,
          status: undefined,
          dateBasis: f.dateBasis === 'paidAt' ? 'approvedAt' : f.dateBasis,
        }),
        { status: { in: UNPAID_STATUSES } },
        queue,
      ],
    },
    include: listInclude,
    orderBy: { approvedAt: 'asc' },
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    referenceNo: r.referenceNo,
    approvedAt: r.approvedAt,
    ageDays: r.approvedAt ? Math.floor((now - r.approvedAt.getTime()) / 86_400_000) : 0,
    submittedBy: names.get(r.submittedById) ?? 'Unknown',
    payeeName: r.payeeName,
    ...lineLabels(r.lines, r),
    requestType: r.requestType,
    paymentSource: r.paymentSource,
    bankAccount: r.bankAccount ? `${r.bankAccount.name} (${r.bankAccount.accountNumber})` : null,
    amount: r.amount.toFixed(2),
    currency: r.currency,
    amountLkr: r.amountLkr.toFixed(2),
    status: r.status,
    paidAmount: r.paidAmount.toFixed(2),
    remainingAmount: r.amount.minus(r.paidAmount).toFixed(2),
    remainingLkr: r.amountLkr.minus(r.paidAmountLkr).toFixed(2),
    version: r.version,
  }));
}

/**
 * Paid register: reference no., paid date, bank, slip/txn no. One row per payment, so an expense paid in
 * parts has several rows, each with its own date, account and amount (also while it is only partly paid).
 */
export async function paidRegister(f: ReportFilters) {
  const byApproval = f.dateBasis === 'approvedAt';
  const rows = await prisma.payment.findMany({
    where: {
      expense: buildWhere({
        ...f,
        status: ['PARTIALLY_PAID', 'PAID'],
        bankAccountId: undefined,
        // Otherwise dated by each payment's own date (below).
        ...(byApproval ? {} : { from: undefined, to: undefined }),
      }),
      ...(!byApproval && (f.from || f.to)
        ? {
            paidAt: {
              ...(f.from ? { gte: colomboStart(f.from) } : {}),
              ...(f.to ? { lte: colomboEnd(f.to) } : {}),
            },
          }
        : {}),
      // The paying account, or the office account a top-up went to.
      ...(f.bankAccountId
        ? {
            OR: [
              { bankAccountId: f.bankAccountId },
              { expense: { requestType: 'TOP_UP' as const, bankAccountId: f.bankAccountId } },
            ],
          }
        : {}),
    },
    include: { expense: { include: listInclude } },
    orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
  });
  const names = await submitterNames(rows.map((p) => p.expense.submittedById));
  return rows.map(({ expense: r, ...p }) => ({
    id: r.id,
    paymentId: p.id,
    referenceNo: r.referenceNo,
    paidAt: p.paidAt,
    bankName: p.bankName,
    accountRef: p.accountRef,
    requestType: r.requestType,
    slipOrTxnNo: p.slipOrTxnNo,
    /** The part of the request this payment covers */
    amount: p.requestAmount.toFixed(2),
    currency: r.currency,
    amountLkr: p.amountLkr.toFixed(2),
    partPayment: isPartPayment(p, r),
    /** What left the paying account, in its currency */
    paidAmount: p.amount.toFixed(2),
    paidCurrency: p.currency,
    exchangeRate: (p.exchangeRate ?? r.exchangeRate)?.toFixed(4) ?? null,
    payeeName: r.payeeName,
    submittedBy: names.get(r.submittedById) ?? 'Unknown',
    ...lineLabels(r.lines, r),
  }));
}

/**
 * VAT bills: fully paid expenses the payer marked as VAT bills, with their VAT (bill × 18/118) and LKR totals.
 * An expense paid in parts is one bill, listed once its last part is paid.
 * Dated by the payment date unless the expense or approval date is asked for.
 */
export async function vatBills(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: {
      AND: [
        buildWhere({ ...f, requestType: 'EXPENSE', status: ['PAID'] }),
        { payments: { some: { isVat: true } } },
      ],
    },
    include: { ...listInclude, payments: { orderBy: { paidAt: 'asc' } } },
    orderBy: { paidAt: 'desc' },
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  let bills = ZERO;
  let vat = ZERO;
  const lines = rows.map((r) => {
    const vatPayment = r.payments.find((p) => p.isVat);
    const vatLkr = vatPayment?.vatAmountLkr ?? ZERO;
    const joined = (values: string[]) => [...new Set(values.filter(Boolean))].join(', ');
    bills = bills.plus(r.amountLkr);
    vat = vat.plus(vatLkr);
    return {
      id: r.id,
      referenceNo: r.referenceNo,
      paidAt: r.paidAt,
      expenseDate: r.expenseDate.toISOString().slice(0, 10),
      payeeName: r.payeeName,
      description: r.description,
      submittedBy: names.get(r.submittedById) ?? 'Unknown',
      paidFrom: joined(r.payments.map((p) => `${p.bankName} ${p.accountRef ?? ''}`.trim())),
      slipOrTxnNo: joined(r.payments.map((p) => p.slipOrTxnNo)),
      amount: r.amount.toFixed(2),
      currency: r.currency,
      amountLkr: r.amountLkr.toFixed(2),
      vatAmount: money(vatPayment?.vatAmount),
      vatAmountLkr: money(vatLkr),
      ...lineLabels(r.lines, r),
    };
  });
  return {
    totals: { count: rows.length, bills: money(bills), vat: money(vat), net: money(bills.minus(vat)) },
    rows: lines,
  };
}

/**
 * Posted adjustments (bank charges = debit / money out, interest and other credits = credit / money in)
 * with totals per direction. `direction` limits it to one side; `accountType` to office or company accounts.
 * Dated by the bank statement date unless the payment (posting) date is asked for.
 */
export async function adjustments(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: {
      AND: [
        buildWhere({
          ...f,
          requestType: 'ADJUSTMENT',
          status: ['PAID'],
          dateBasis: f.dateBasis === 'paidAt' ? 'paidAt' : 'expenseDate',
        }),
        ...(f.direction ? [{ adjustmentDirection: f.direction }] : []),
        ...(f.accountType ? [{ bankAccount: { is: { type: f.accountType } } }] : []),
      ],
    },
    include: { ...listInclude, bankAccount: { select: { name: true, accountNumber: true, type: true } } },
    orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  let debit = ZERO;
  let credit = ZERO;
  const lines = rows.map((r) => {
    // Totals in LKR (adjustments on a USD account carry their rate).
    if (r.adjustmentDirection === 'CREDIT') credit = credit.plus(r.amountLkr);
    else debit = debit.plus(r.amountLkr);
    return {
      id: r.id,
      referenceNo: r.referenceNo,
      statementDate: r.expenseDate.toISOString().slice(0, 10),
      account: r.bankAccount ? `${r.bankAccount.name} (${r.bankAccount.accountNumber})` : '',
      accountType:
        r.bankAccount?.type ??
        (r.paymentSource === 'USER_ACCOUNT' ? ('USER' as const) : ('COMPANY' as const)),
      direction: r.adjustmentDirection ?? 'DEBIT',
      category: r.category.name,
      description: r.description,
      submittedBy: names.get(r.submittedById) ?? 'Unknown',
      amount: r.amount.toFixed(2),
      currency: r.currency,
      amountLkr: r.amountLkr.toFixed(2),
    };
  });
  return {
    totals: { debit: money(debit), credit: money(credit), net: money(credit.minus(debit)) },
    rows: lines,
  };
}

/** Colombo calendar day (YYYY-MM-DD) of a timestamp. */
function colomboDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(d);
}

type MovementKind =
  | 'TOP_UP_IN'
  | 'TOP_UP_OUT'
  | 'TRANSFER_IN'
  | 'TRANSFER_OUT'
  | 'EXPENSE'
  | 'INCOME'
  | 'CREDIT'
  | 'CHARGE';

/**
 * Account balances for a period, for office and company accounts: balance at the start of the period
 * (opening balance + everything posted before it), money in, money out, and the closing balance,
 * plus every movement in the period.
 *
 * Money moves on the account where it actually moved:
 * - a top-up is money out of the company account it was paid from and money in to the office account;
 * - an expense is money out of each account it was paid from, payment by payment (it may be paid in parts);
 * - an adjustment is money in (interest, credits) or out (bank charges) of the adjusted account;
 * - a transfer is money out of the sending account (amount) and money in to the receiving one (toAmount);
 * - project income is money in to the account that received it.
 * Adjustments, transfers and income are dated by the bank statement date; payments by the payment date.
 * Paid/posted money only.
 */
export async function accountBalances(f: ReportFilters) {
  const accountSelect = {
    id: true,
    type: true,
    name: true,
    bankName: true,
    accountNumber: true,
    currency: true,
    openingBalance: true,
    isActive: true,
  } as const;
  const accounts = await prisma.bankAccount.findMany({
    where: {
      ...(f.accountType ? { type: f.accountType } : {}),
      ...(f.bankAccountId ? { id: f.bankAccountId } : {}),
    },
    select: accountSelect,
    orderBy: [{ type: 'desc' }, { name: 'asc' }],
  });
  const ids = accounts.map((a) => a.id);
  const expenses = ids.length
    ? await prisma.expense.findMany({
        where: {
          OR: [
            {
              ...POSTED_ON_OWN_ACCOUNT,
              OR: [{ bankAccountId: { in: ids } }, { fromAccountId: { in: ids } }],
            },
            { payments: { some: { bankAccountId: { in: ids } } } },
          ],
        },
        include: {
          project: { select: { code: true } },
          category: { select: { name: true } },
          lines: lineLabelInclude,
          bankAccount: { select: { id: true, name: true, accountNumber: true } },
          fromAccount: { select: { id: true, name: true, accountNumber: true } },
          payments: {
            select: {
              bankAccountId: true,
              paidAt: true,
              slipOrTxnNo: true,
              amount: true,
              requestAmount: true,
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      })
    : [];
  const names = await submitterNames(expenses.map((r) => r.submittedById));

  const newBucket = () => ({ before: ZERO, moneyIn: ZERO, moneyOut: ZERO, active: false });
  const buckets = new Map(accounts.map((a) => [a.id, newBucket()]));
  const label = (a: { name: string; accountNumber: string }) => `${a.name} (${a.accountNumber})`;
  const byId = new Map(accounts.map((a) => [a.id, a]));

  type Row = {
    id: string;
    referenceNo: string | null;
    date: string;
    accountId: string;
    account: string;
    accountType: 'USER' | 'COMPANY';
    /** The account's currency (amount is in it) */
    currency: string;
    kind: MovementKind;
    direction: 'IN' | 'OUT';
    description: string;
    category: string;
    project: string | null;
    submittedBy: string;
    slipOrTxnNo: string | null;
    amount: string;
    /** The account's balance after this movement, in its currency */
    balance: string;
  };
  /** When the movement happened, to order movements of the same day. */
  const rows: (Row & { at: number })[] = [];

  for (const e of expenses) {
    // Each leg is in the currency of its account: the request's own account uses the LKR value
    // (or the USD amount of an adjustment on a USD account); the paying account uses the payment amount.
    const legs: {
      accountId: string;
      kind: MovementKind;
      day: string;
      amount: Prisma.Decimal;
      slip: string | null;
      part?: boolean;
      /** Timestamp, to order movements of the same day */
      at: number;
    }[] = [];
    const postedAt = (e.paidAt ?? e.createdAt).getTime();
    const lastSlip = e.payments.at(-1)?.slipOrTxnNo ?? null;
    if (e.requestType === 'TRANSFER') {
      const day = e.expenseDate.toISOString().slice(0, 10);
      if (e.fromAccountId && byId.has(e.fromAccountId))
        legs.push({ accountId: e.fromAccountId, kind: 'TRANSFER_OUT', day, amount: e.amount, slip: null, at: postedAt });
      if (e.bankAccountId && byId.has(e.bankAccountId))
        legs.push({
          accountId: e.bankAccountId,
          kind: 'TRANSFER_IN',
          day,
          amount: e.toAmount ?? e.amount,
          slip: null,
          at: postedAt,
        });
    } else if (e.requestType !== 'EXPENSE' && e.bankAccountId && byId.has(e.bankAccountId)) {
      const amount = byId.get(e.bankAccountId)!.currency === BASE_CURRENCY ? e.amountLkr : e.amount;
      if (e.requestType === 'ADJUSTMENT' || e.requestType === 'INCOME') {
        legs.push({
          accountId: e.bankAccountId,
          kind:
            e.requestType === 'INCOME' ? 'INCOME' : e.adjustmentDirection === 'CREDIT' ? 'CREDIT' : 'CHARGE',
          day: e.expenseDate.toISOString().slice(0, 10),
          amount,
          slip: null,
          at: postedAt,
        });
      } else {
        legs.push({
          accountId: e.bankAccountId,
          kind: 'TOP_UP_IN',
          day: colomboDay(e.payments.at(-1)?.paidAt ?? e.paidAt ?? e.expenseDate),
          amount,
          slip: lastSlip,
          at: (e.payments.at(-1)?.paidAt ?? e.paidAt ?? e.createdAt).getTime(),
        });
      }
    }
    for (const p of e.payments) {
      if (!p.bankAccountId || !byId.has(p.bankAccountId)) continue;
      legs.push({
        accountId: p.bankAccountId,
        kind: e.requestType === 'TOP_UP' ? 'TOP_UP_OUT' : 'EXPENSE',
        day: colomboDay(p.paidAt),
        amount: p.amount,
        slip: p.slipOrTxnNo,
        part: isPartPayment(p, e),
        at: p.paidAt.getTime(),
      });
    }

    for (const leg of legs) {
      if (f.to && leg.day > f.to) continue;
      const b = buckets.get(leg.accountId)!;
      const into =
        leg.kind === 'TOP_UP_IN' || leg.kind === 'TRANSFER_IN' || leg.kind === 'INCOME' || leg.kind === 'CREDIT';
      if (f.from && leg.day < f.from) {
        b.before = into ? b.before.plus(leg.amount) : b.before.minus(leg.amount);
        continue;
      }
      b.active = true;
      if (into) b.moneyIn = b.moneyIn.plus(leg.amount);
      else b.moneyOut = b.moneyOut.plus(leg.amount);
      const acct = byId.get(leg.accountId)!;
      rows.push({
        id: e.id,
        referenceNo: e.referenceNo,
        date: leg.day,
        accountId: acct.id,
        account: label(acct),
        accountType: acct.type,
        currency: acct.currency,
        kind: leg.kind,
        direction: into ? 'IN' : 'OUT',
        description:
          leg.kind === 'TOP_UP_OUT' && e.bankAccount
            ? `Top-up to ${label(e.bankAccount)}`
            : leg.kind === 'TRANSFER_OUT' && e.bankAccount
              ? `Transfer to ${label(e.bankAccount)} · ${e.description}`
              : leg.kind === 'TRANSFER_IN' && e.fromAccount
                ? `Transfer from ${label(e.fromAccount)} · ${e.description}`
                : leg.kind === 'EXPENSE' || leg.kind === 'INCOME'
                  ? `${e.payeeName} · ${e.description}${leg.part ? ' (part payment)' : ''}`
                  : e.description,
        ...lineLabels(e.lines, e),
        submittedBy: names.get(e.submittedById) ?? 'Unknown',
        slipOrTxnNo: leg.slip,
        amount: leg.amount.toFixed(2),
        balance: '',
        at: leg.at,
      });
    }
  }

  // Totals per currency: LKR and USD accounts are never added together.
  const totals = new Map<
    string,
    { opening: Prisma.Decimal; moneyIn: Prisma.Decimal; moneyOut: Prisma.Decimal }
  >();
  const lines = accounts
    // Inactive accounts only when something happened on them or they still hold money.
    .filter((a) => {
      const b = buckets.get(a.id)!;
      return a.isActive || b.active || !a.openingBalance.plus(b.before).isZero();
    })
    .map((a) => {
      const b = buckets.get(a.id)!;
      const opening = a.openingBalance.plus(b.before);
      const total = totals.get(a.currency) ?? { opening: ZERO, moneyIn: ZERO, moneyOut: ZERO };
      totals.set(a.currency, {
        opening: total.opening.plus(opening),
        moneyIn: total.moneyIn.plus(b.moneyIn),
        moneyOut: total.moneyOut.plus(b.moneyOut),
      });
      return {
        accountId: a.id,
        account: label(a),
        accountType: a.type,
        currency: a.currency,
        bankName: a.bankName,
        opening: money(opening),
        moneyIn: money(b.moneyIn),
        moneyOut: money(b.moneyOut),
        closing: money(opening.plus(b.moneyIn).minus(b.moneyOut)),
      };
    });
  const totalFor = (currency: string) => {
    const t = totals.get(currency) ?? { opening: ZERO, moneyIn: ZERO, moneyOut: ZERO };
    return {
      currency,
      opening: money(t.opening),
      moneyIn: money(t.moneyIn),
      moneyOut: money(t.moneyOut),
      closing: money(t.opening.plus(t.moneyIn).minus(t.moneyOut)),
    };
  };
  // Statement order: account by account, oldest movement first, each with the balance after it
  // (starting from the balance at the start of the period).
  const accountOrder = new Map(accounts.map((a, i) => [a.id, i]));
  rows.sort(
    (a, b) =>
      accountOrder.get(a.accountId)! - accountOrder.get(b.accountId)! ||
      a.date.localeCompare(b.date) ||
      a.at - b.at ||
      (a.referenceNo ?? '').localeCompare(b.referenceNo ?? ''),
  );
  const running = new Map(
    accounts.map((a) => [a.id, a.openingBalance.plus(buckets.get(a.id)!.before)] as const),
  );
  const statement: Row[] = rows.map(({ at: _at, ...row }) => {
    const before = running.get(row.accountId)!;
    const after = row.direction === 'IN' ? before.plus(row.amount) : before.minus(row.amount);
    running.set(row.accountId, after);
    return { ...row, balance: money(after) };
  });

  return {
    /** LKR accounts only */
    totals: totalFor(BASE_CURRENCY),
    /** One line per currency present (LKR first) */
    totalsByCurrency: [...totals.keys()]
      .sort((a, b) => (a === BASE_CURRENCY ? -1 : b === BASE_CURRENCY ? 1 : a.localeCompare(b)))
      .map(totalFor),
    accounts: lines,
    /** Account by account, oldest first, with the running balance */
    rows: statement,
  };
}

// ───────────── Project income ─────────────

/**
 * Posted project income (money received for a project), newest first, with the LKR total.
 * Dated by the bank statement date unless the posting date is asked for.
 */
export async function income(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: buildWhere({
      ...f,
      requestType: 'INCOME',
      status: ['PAID'],
      dateBasis: f.dateBasis === 'paidAt' ? 'paidAt' : 'expenseDate',
    }),
    include: {
      project: { select: { code: true, name: true } },
      category: { select: { name: true } },
      bankAccount: { select: { name: true, accountNumber: true } },
    },
    orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  let total = ZERO;
  const lines = rows.map((r) => {
    total = total.plus(r.amountLkr);
    return {
      id: r.id,
      referenceNo: r.referenceNo,
      date: r.expenseDate.toISOString().slice(0, 10),
      project: r.project?.code ?? null,
      projectName: r.project?.name ?? null,
      receivedFrom: r.payeeName,
      category: r.category.name,
      account: r.bankAccount ? `${r.bankAccount.name} (${r.bankAccount.accountNumber})` : '',
      description: r.description,
      submittedBy: names.get(r.submittedById) ?? 'Unknown',
      amount: r.amount.toFixed(2),
      currency: r.currency,
      exchangeRate: r.exchangeRate?.toFixed(4) ?? null,
      amountLkr: r.amountLkr.toFixed(2),
    };
  });
  return { totals: { count: lines.length, total: money(total) }, rows: lines };
}

/**
 * Income vs spend per project, in LKR: posted income, approved/paid spend (from the request lines, so a
 * split expense is shared out over its projects) and the difference. General (no-project) spend is left out.
 */
export async function projectSummary(f: ReportFilters) {
  const base: ReportFilters = { ...f, status: undefined, requestType: undefined, categoryId: undefined };
  const onProject = f.projectId ? { projectId: f.projectId } : { projectId: { not: null } };
  const [spend, received] = await Promise.all([
    prisma.expenseLine.groupBy({
      by: ['projectId'],
      where: { expense: buildWhere(base, SPEND_STATUSES, true), ...onProject },
      _sum: { amountLkr: true },
    }),
    prisma.expenseLine.groupBy({
      by: ['projectId'],
      where: { expense: buildWhere({ ...base, requestType: 'INCOME', status: ['PAID'] }), ...onProject },
      _sum: { amountLkr: true },
    }),
  ]);
  const byProjectId = new Map<string, { income: Prisma.Decimal; spend: Prisma.Decimal }>();
  const entry = (id: string) => {
    let e = byProjectId.get(id);
    if (!e) byProjectId.set(id, (e = { income: ZERO, spend: ZERO }));
    return e;
  };
  for (const g of spend) if (g.projectId) entry(g.projectId).spend = g._sum.amountLkr ?? ZERO;
  for (const g of received) if (g.projectId) entry(g.projectId).income = g._sum.amountLkr ?? ZERO;
  const projects = await prisma.project.findMany({
    where: { id: { in: [...byProjectId.keys()] } },
    select: { id: true, code: true, name: true, client: true },
    orderBy: { code: 'asc' },
  });
  let totalIncome = ZERO;
  let totalSpend = ZERO;
  const rows = projects.map((p) => {
    const t = byProjectId.get(p.id)!;
    totalIncome = totalIncome.plus(t.income);
    totalSpend = totalSpend.plus(t.spend);
    return {
      projectId: p.id,
      code: p.code,
      name: p.name,
      client: p.client,
      income: money(t.income),
      spend: money(t.spend),
      net: money(t.income.minus(t.spend)),
    };
  });
  return {
    totals: { income: money(totalIncome), spend: money(totalSpend), net: money(totalIncome.minus(totalSpend)) },
    rows,
  };
}

// ───────────── Director dashboard ─────────────

function colomboMonthStart(offsetMonths = 0): Date {
  const now = new Date(Date.now() + 5.5 * 3_600_000); // shift to Colombo wall clock
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offsetMonths, 1));
  return new Date(d.getTime() - 5.5 * 3_600_000);
}

function toColomboDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(d);
}

async function sumCount(where: Prisma.ExpenseWhereInput) {
  const r = await prisma.expense.aggregate({ where, _count: { _all: true }, _sum: { amountLkr: true } });
  return { count: r._count._all, total: money(r._sum.amountLkr) };
}

/** Spend paid since a date: each expense payment (parts included) plus posted bank charges. */
async function paidSince(since: Date) {
  const [payments, charges] = await Promise.all([
    prisma.payment.aggregate({
      where: { paidAt: { gte: since }, expense: { requestType: 'EXPENSE' } },
      _count: { _all: true },
      _sum: { amountLkr: true },
    }),
    prisma.expense.aggregate({
      where: {
        requestType: 'ADJUSTMENT',
        adjustmentDirection: 'DEBIT',
        status: 'PAID',
        paidAt: { gte: since },
      },
      _count: { _all: true },
      _sum: { amountLkr: true },
    }),
  ]);
  return {
    count: payments._count._all + charges._count._all,
    total: money((payments._sum.amountLkr ?? ZERO).plus(charges._sum.amountLkr ?? ZERO)),
  };
}

/** Approved expenses and top-ups not fully paid, with what is still to pay (LKR). */
async function stillToPay() {
  const r = await prisma.expense.aggregate({
    where: { status: { in: UNPAID_STATUSES }, requestType: { in: ['EXPENSE', 'TOP_UP'] } },
    _count: { _all: true },
    _sum: { amountLkr: true, paidAmountLkr: true },
  });
  return {
    count: r._count._all,
    total: money((r._sum.amountLkr ?? ZERO).minus(r._sum.paidAmountLkr ?? ZERO)),
  };
}

export async function directorDashboard(auth: AuthContext) {
  const monthStart = colomboMonthStart(0);
  const yearAgo = colomboMonthStart(-11);
  const [mine, pendingAll, approvedThisMonth, paidThisMonth, awaitingPayment] = await Promise.all([
    pendingForApprover(auth),
    sumCount({ status: 'PENDING_APPROVAL' }),
    sumCount({
      AND: [SPEND_WHERE, { approvedAt: { gte: monthStart }, status: { in: SPEND_STATUSES } }],
    }),
    paidSince(monthStart),
    stillToPay(),
  ]);

  const trendRows = await prisma.$queryRaw<
    { month: string; approved: Prisma.Decimal | null; paid: Prisma.Decimal | null }[]
  >(Prisma.sql`
    SELECT to_char(date_trunc('month', ("approvedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Colombo'), 'YYYY-MM') AS month,
           SUM("amountLkr") AS approved,
           SUM(CASE WHEN "status" = 'PAID' THEN "amountLkr" ELSE "paidAmountLkr" END) AS paid
    FROM "Expense"
    WHERE "approvedAt" >= ${yearAgo} AND "status" IN ('APPROVED', 'PARTIALLY_PAID', 'PAID')
      AND ("requestType" = 'EXPENSE' OR ("requestType" = 'ADJUSTMENT' AND "adjustmentDirection" = 'DEBIT'))
    GROUP BY 1 ORDER BY 1`);
  const trendMap = new Map(trendRows.map((r) => [r.month, r]));
  const monthlyTrend = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(colomboMonthStart(i - 11).getTime() + 6 * 3_600_000);
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const r = trendMap.get(key);
    return { month: key, approved: money(r?.approved), paid: money(r?.paid) };
  });

  // Last 12 months of approved/paid spend, sub-categories rolled into parents.
  const last12: ReportFilters = { dateBasis: 'approvedAt', from: toColomboDate(yearAgo) };
  const [byCat, byProj] = await Promise.all([byCategory(last12), byProject(last12)]);

  return {
    kpis: {
      pendingMine: { count: mine.length, total: money(mine.reduce((a, e) => a.plus(e.amountLkr), ZERO)) },
      pendingAll,
      approvedThisMonth,
      paidThisMonth,
      awaitingPayment,
    },
    monthlyTrend,
    spendByCategory: byCat.map((c) => ({
      categoryId: c.categoryId,
      code: c.code,
      name: c.name,
      total: c.total,
    })),
    spendByProject: byProj
      .slice(0, 8)
      .map((p) => ({ projectId: p.projectId, code: p.code, name: p.name, total: p.total })),
    needsMyApproval: mine.slice(0, 10),
  };
}
