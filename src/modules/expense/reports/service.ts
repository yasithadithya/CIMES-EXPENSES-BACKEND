import { Prisma, type ExpenseStatus } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { pendingForApprover } from '../expenses/service';

export const SPEND_STATUSES: ExpenseStatus[] = ['APPROVED', 'PAID'];

/**
 * Company spend = expenses (from any account) + debit adjustments (bank charges).
 * Top-ups only move money between company accounts, so they are left out (otherwise an office-account
 * expense would be counted twice: once as the expense, once as the top-up that funded it).
 * Credit adjustments (interest) are reported separately (see adjustments()).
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
  /** When omitted, spend reports use SPEND_WHERE. */
  requestType?: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT';
  paymentSource?: 'USER_ACCOUNT' | 'MAIN_ACCOUNT';
  bankAccountId?: string;
  scope?: 'PROJECT' | 'GENERAL';
  submittedById?: string;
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

export function buildWhere(f: ReportFilters, defaultStatuses?: ExpenseStatus[], spendOnly = false): Prisma.ExpenseWhereInput {
  const and: Prisma.ExpenseWhereInput[] = [];
  if (spendOnly && !f.requestType) and.push(SPEND_WHERE);
  if (f.paymentSource) and.push({ paymentSource: f.paymentSource });
  // The request's own account (office account, top-up target, adjusted account) or the account it was paid from
  // (company-account expenses and top-ups have the paying company account only on the payment).
  if (f.bankAccountId) and.push({ OR: [{ bankAccountId: f.bankAccountId }, { payment: { is: { bankAccountId: f.bankAccountId } } }] });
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
      and.push({ [f.dateBasis]: { ...(f.from ? { gte: colomboStart(f.from) } : {}), ...(f.to ? { lte: colomboEnd(f.to) } : {}) } });
    }
  }
  if (f.projectId) and.push({ projectId: f.projectId });
  if (f.categoryId) and.push({ OR: [{ categoryId: f.categoryId }, { category: { parentId: f.categoryId } }] });
  if (f.requestType) and.push({ requestType: f.requestType });
  if (f.scope) and.push({ scope: f.scope });
  if (f.submittedById) and.push({ submittedById: f.submittedById });
  return and.length ? { AND: and } : {};
}

export async function byUser(f: ReportFilters) {
  const groups = await prisma.expense.groupBy({
    by: ['submittedById'],
    where: buildWhere(f, SPEND_STATUSES, true),
    _count: { _all: true },
    _sum: { amount: true },
  });
  const users = await prisma.user.findMany({ where: { id: { in: groups.map((g) => g.submittedById) } }, select: { id: true, fullName: true, username: true } });
  const map = new Map(users.map((u) => [u.id, u]));
  return groups
    .map((g) => ({
      userId: g.submittedById,
      fullName: map.get(g.submittedById)?.fullName ?? 'Unknown',
      username: map.get(g.submittedById)?.username ?? '',
      count: g._count._all,
      total: money(g._sum.amount),
    }))
    .sort((a, b) => Number(b.total) - Number(a.total));
}

export async function byProject(f: ReportFilters) {
  const groups = await prisma.expense.groupBy({
    by: ['projectId'],
    where: buildWhere(f, SPEND_STATUSES, true),
    _count: { _all: true },
    _sum: { amount: true },
  });
  const ids = groups.map((g) => g.projectId).filter((x): x is string => !!x);
  const projects = await prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, client: true } });
  const map = new Map(projects.map((p) => [p.id, p]));
  return groups
    .map((g) => {
      const p = g.projectId ? map.get(g.projectId) : null;
      return {
        projectId: g.projectId,
        code: p?.code ?? 'GENERAL',
        name: p?.name ?? 'General (no project)',
        client: p?.client ?? null,
        count: g._count._all,
        total: money(g._sum.amount),
      };
    })
    .sort((a, b) => Number(b.total) - Number(a.total));
}

/** Category totals with sub-categories rolled up into their parent. */
export async function byCategory(f: ReportFilters) {
  const groups = await prisma.expense.groupBy({
    by: ['categoryId'],
    where: buildWhere(f, SPEND_STATUSES, true),
    _count: { _all: true },
    _sum: { amount: true },
  });
  const cats = await prisma.expenseCategory.findMany({ select: { id: true, code: true, name: true, parentId: true } });
  const catMap = new Map(cats.map((c) => [c.id, c]));
  interface Node {
    categoryId: string;
    code: string;
    name: string;
    count: number;
    total: Prisma.Decimal;
    children: { categoryId: string; code: string; name: string; count: number; total: string }[];
  }
  const top = new Map<string, Node>();
  const ensureTop = (id: string): Node => {
    let n = top.get(id);
    if (!n) {
      const c = catMap.get(id);
      n = { categoryId: id, code: c?.code ?? '?', name: c?.name ?? 'Unknown', count: 0, total: ZERO, children: [] };
      top.set(id, n);
    }
    return n;
  };
  for (const g of groups) {
    const c = catMap.get(g.categoryId);
    const sum = g._sum.amount ?? ZERO;
    if (c?.parentId) {
      const parent = ensureTop(c.parentId);
      parent.count += g._count._all;
      parent.total = parent.total.plus(sum);
      parent.children.push({ categoryId: c.id, code: c.code, name: c.name, count: g._count._all, total: money(sum) });
    } else {
      const n = ensureTop(g.categoryId);
      n.count += g._count._all;
      n.total = n.total.plus(sum);
    }
  }
  return [...top.values()]
    .map((n) => ({ ...n, total: money(n.total), children: n.children.sort((a, b) => Number(b.total) - Number(a.total)) }))
    .sort((a, b) => Number(b.total) - Number(a.total));
}

export async function byStatus(f: ReportFilters) {
  const groups = await prisma.expense.groupBy({
    by: ['status'],
    where: buildWhere({ ...f, status: undefined }, undefined, true),
    _count: { _all: true },
    _sum: { amount: true },
  });
  return groups.map((g) => ({ status: g.status, count: g._count._all, total: money(g._sum.amount) }));
}

function stats(hours: number[]) {
  if (hours.length === 0) return { count: 0, avgHours: null, medianHours: null, p90Hours: null };
  const s = [...hours].sort((a, b) => a - b);
  const pick = (q: number) => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!;
  const round = (n: number) => Math.round(n * 10) / 10;
  return { count: s.length, avgHours: round(s.reduce((a, b) => a + b, 0) / s.length), medianHours: round(pick(0.5)), p90Hours: round(pick(0.9)) };
}

/** Approval turnaround: final submission → approval, plus per-level time (previous action → this action). */
export async function turnaround(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: { AND: [buildWhere({ ...f, dateBasis: f.dateBasis === 'expenseDate' ? 'approvedAt' : f.dateBasis }, SPEND_STATUSES), { approvedAt: { not: null } }] },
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
    byLevel: [...perLevel.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([level, hs]) => ({ level, ...stats(hs) })),
  };
}

const listInclude = {
  project: { select: { code: true, name: true } },
  bankAccount: { select: { name: true, accountNumber: true } },
  category: { select: { code: true, name: true } },
  payment: true,
} as const;

async function submitterNames(ids: string[]) {
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, fullName: true } });
  return new Map(users.map((u) => [u.id, u.fullName]));
}

/** Approved but not yet paid, oldest first, with age in days. */
/**
 * Approved but not yet paid, oldest first, with age in days.
 * financeQueue: only what Finance pays (company-account expenses and top-ups); office-account expenses are paid by their submitters.
 */
export async function unpaid(f: ReportFilters, opts: { financeQueue?: boolean } = {}) {
  const queue: Prisma.ExpenseWhereInput = opts.financeQueue
    ? { OR: [{ requestType: 'TOP_UP' }, { requestType: 'EXPENSE', paymentSource: 'MAIN_ACCOUNT' }] }
    : {};
  const rows = await prisma.expense.findMany({
    where: {
      AND: [buildWhere({ ...f, status: undefined, dateBasis: f.dateBasis === 'paidAt' ? 'approvedAt' : f.dateBasis }), { status: 'APPROVED' }, queue],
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
    project: r.project?.code ?? null,
    category: r.category.name,
    requestType: r.requestType,
    paymentSource: r.paymentSource,
    bankAccount: r.bankAccount ? `${r.bankAccount.name} (${r.bankAccount.accountNumber})` : null,
    amount: r.amount.toFixed(2),
    version: r.version,
  }));
}

/** Paid register: reference no., paid date, bank, slip/txn no. */
export async function paidRegister(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: { AND: [buildWhere({ ...f, status: ['PAID'], dateBasis: f.dateBasis === 'expenseDate' ? 'paidAt' : f.dateBasis }), { payment: { isNot: null } }] },
    include: listInclude,
    orderBy: { paidAt: 'desc' },
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  return rows.map((r) => ({
    id: r.id,
    referenceNo: r.referenceNo,
    paidAt: r.payment?.paidAt ?? r.paidAt,
    bankName: r.payment?.bankName ?? '',
    accountRef: r.payment?.accountRef ?? null,
    requestType: r.requestType,
    slipOrTxnNo: r.payment?.slipOrTxnNo ?? '',
    amount: r.amount.toFixed(2),
    payeeName: r.payeeName,
    submittedBy: names.get(r.submittedById) ?? 'Unknown',
    project: r.project?.code ?? null,
    category: r.category.name,
  }));
}

/** Posted adjustments (bank charges = debit, interest = credit) with totals per direction. */
export async function adjustments(f: ReportFilters) {
  const rows = await prisma.expense.findMany({
    where: {
      AND: [
        buildWhere({ ...f, requestType: 'ADJUSTMENT', status: ['PAID'], dateBasis: f.dateBasis === 'expenseDate' ? 'expenseDate' : 'paidAt' }),
      ],
    },
    include: listInclude,
    orderBy: { expenseDate: 'desc' },
  });
  const names = await submitterNames(rows.map((r) => r.submittedById));
  let debit = ZERO;
  let credit = ZERO;
  const lines = rows.map((r) => {
    if (r.adjustmentDirection === 'CREDIT') credit = credit.plus(r.amount);
    else debit = debit.plus(r.amount);
    return {
      id: r.id,
      referenceNo: r.referenceNo,
      statementDate: r.expenseDate.toISOString().slice(0, 10),
      account: r.bankAccount ? `${r.bankAccount.name} (${r.bankAccount.accountNumber})` : '',
      accountType: r.paymentSource === 'USER_ACCOUNT' ? ('USER' as const) : ('COMPANY' as const),
      direction: r.adjustmentDirection ?? 'DEBIT',
      category: r.category.name,
      description: r.description,
      submittedBy: names.get(r.submittedById) ?? 'Unknown',
      amount: r.amount.toFixed(2),
    };
  });
  return { totals: { debit: money(debit), credit: money(credit), net: money(credit.minus(debit)) }, rows: lines };
}

/**
 * Money in and out of company accounts (posted only). Unlike the spend reports this includes top-ups:
 * a top-up is money leaving a company account, even though it only becomes spend when the staff member uses it.
 * The account is the one the money actually moved on: the payment's account for expenses and top-ups,
 * the adjusted account for adjustments.
 */
export async function accountMovements(f: ReportFilters) {
  const company: Prisma.BankAccountWhereInput = { type: 'COMPANY', ...(f.bankAccountId ? { id: f.bankAccountId } : {}) };
  const accountSelect = { id: true, name: true, bankName: true, accountNumber: true } as const;
  const [rows, accounts] = await Promise.all([
    prisma.expense.findMany({
      where: {
        AND: [
          buildWhere({ ...f, status: ['PAID'], paymentSource: undefined, bankAccountId: undefined }),
          {
            OR: [
              { requestType: { in: ['EXPENSE', 'TOP_UP'] }, payment: { is: { bankAccount: { is: company } } } },
              { requestType: 'ADJUSTMENT', bankAccount: { is: company } },
            ],
          },
        ],
      },
      include: {
        project: { select: { code: true } },
        category: { select: { name: true } },
        bankAccount: { select: accountSelect },
        payment: { include: { bankAccount: { select: accountSelect } } },
      },
      orderBy: { paidAt: 'desc' },
    }),
    prisma.bankAccount.findMany({ where: { ...company, isActive: true }, select: accountSelect, orderBy: { name: 'asc' } }),
  ]);
  const names = await submitterNames(rows.map((r) => r.submittedById));

  type Account = { id: string; name: string; bankName: string; accountNumber: string };
  const label = (a: Account) => `${a.name} (${a.accountNumber})`;
  const newBucket = () => ({ topUps: ZERO, expenses: ZERO, charges: ZERO, moneyIn: ZERO });
  const buckets = new Map<string, { account: Account; t: ReturnType<typeof newBucket> }>();
  for (const a of accounts) buckets.set(a.id, { account: a, t: newBucket() });
  const all = newBucket();

  const lines = rows.flatMap((r) => {
    const account = r.requestType === 'ADJUSTMENT' ? r.bankAccount : r.payment?.bankAccount;
    if (!account) return [];
    let b = buckets.get(account.id);
    if (!b) buckets.set(account.id, (b = { account, t: newBucket() }));
    const key =
      r.requestType === 'TOP_UP' ? 'topUps' : r.requestType === 'EXPENSE' ? 'expenses' : r.adjustmentDirection === 'CREDIT' ? 'moneyIn' : 'charges';
    b.t[key] = b.t[key].plus(r.amount);
    all[key] = all[key].plus(r.amount);
    return [
      {
        id: r.id,
        referenceNo: r.referenceNo,
        date: (r.requestType === 'ADJUSTMENT' ? r.expenseDate : (r.payment?.paidAt ?? r.paidAt ?? r.expenseDate)).toISOString(),
        account: label(account),
        accountId: account.id,
        requestType: r.requestType,
        direction: key === 'moneyIn' ? ('IN' as const) : ('OUT' as const),
        description:
          r.requestType === 'TOP_UP' && r.bankAccount ? `Top-up → ${r.bankAccount.name} (${r.bankAccount.accountNumber})` : `${r.payeeName} · ${r.description}`,
        submittedBy: names.get(r.submittedById) ?? 'Unknown',
        project: r.project?.code ?? null,
        category: r.category.name,
        slipOrTxnNo: r.payment?.slipOrTxnNo ?? null,
        amount: r.amount.toFixed(2),
      },
    ];
  });

  const shape = (t: ReturnType<typeof newBucket>) => {
    const out = t.topUps.plus(t.expenses).plus(t.charges);
    return {
      topUps: money(t.topUps),
      expenses: money(t.expenses),
      charges: money(t.charges),
      moneyOut: money(out),
      moneyIn: money(t.moneyIn),
      net: money(t.moneyIn.minus(out)),
    };
  };
  return {
    totals: shape(all),
    accounts: [...buckets.values()]
      .sort((a, b) => a.account.name.localeCompare(b.account.name))
      .map(({ account, t }) => ({ accountId: account.id, account: label(account), bankName: account.bankName, ...shape(t) })),
    rows: lines,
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
  const r = await prisma.expense.aggregate({ where, _count: { _all: true }, _sum: { amount: true } });
  return { count: r._count._all, total: money(r._sum.amount) };
}

export async function directorDashboard(auth: AuthContext) {
  const monthStart = colomboMonthStart(0);
  const yearAgo = colomboMonthStart(-11);
  const [mine, pendingAll, approvedThisMonth, paidThisMonth, awaitingPayment] = await Promise.all([
    pendingForApprover(auth),
    sumCount({ status: 'PENDING_APPROVAL' }),
    sumCount({ AND: [SPEND_WHERE, { approvedAt: { gte: monthStart }, status: { in: ['APPROVED', 'PAID'] } }] }),
    sumCount({ AND: [SPEND_WHERE, { paidAt: { gte: monthStart }, status: 'PAID' }] }),
    sumCount({ status: 'APPROVED', requestType: { not: 'ADJUSTMENT' } }),
  ]);

  const trendRows = await prisma.$queryRaw<{ month: string; approved: Prisma.Decimal | null; paid: Prisma.Decimal | null }[]>(Prisma.sql`
    SELECT to_char(date_trunc('month', ("approvedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Colombo'), 'YYYY-MM') AS month,
           SUM("amount") AS approved,
           SUM(CASE WHEN "status" = 'PAID' THEN "amount" ELSE 0 END) AS paid
    FROM "Expense"
    WHERE "approvedAt" >= ${yearAgo} AND "status" IN ('APPROVED', 'PAID')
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
      pendingMine: { count: mine.length, total: money(mine.reduce((a, e) => a.plus(e.amount), ZERO)) },
      pendingAll,
      approvedThisMonth,
      paidThisMonth,
      awaitingPayment,
    },
    monthlyTrend,
    spendByCategory: byCat.map((c) => ({ categoryId: c.categoryId, code: c.code, name: c.name, total: c.total })),
    spendByProject: byProj.slice(0, 8).map((p) => ({ projectId: p.projectId, code: p.code, name: p.name, total: p.total })),
    needsMyApproval: mine.slice(0, 10),
  };
}
