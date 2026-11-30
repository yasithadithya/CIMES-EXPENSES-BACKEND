import type { Response } from 'express';
import { z, type ZodTypeAny } from 'zod';
import { createModuleRouter, dateOnly, ok, sendCsv, toCsv } from '../../../core/http';
import { expenseStatus, expenseSummarySchema } from '../expenses/schemas';
import * as r from './service';

const m = createModuleRouter('/reports', 'Reports');

const filters = z.object({
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  dateBasis: z.enum(['expenseDate', 'approvedAt', 'paidAt']).default('expenseDate'),
  status: z
    .string()
    .regex(/^[A-Z_]+(,[A-Z_]+)*$/)
    .optional()
    .transform((v) => (v ? (v.split(',') as z.infer<typeof expenseStatus>[]) : undefined))
    .refine((v) => !v || v.every((s) => expenseStatus.safeParse(s).success), 'Unknown status'),
  projectId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  requestType: z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME']).optional(),
  paymentSource: z.enum(['USER_ACCOUNT', 'MAIN_ACCOUNT']).optional(),
  bankAccountId: z.string().uuid().optional(),
  scope: z.enum(['PROJECT', 'GENERAL']).optional(),
  submittedById: z.string().uuid().optional(),
  /** Adjustments: DEBIT = bank charges (money out), CREDIT = interest and credits (money in) */
  direction: z.enum(['DEBIT', 'CREDIT']).optional(),
  /** Bank reports: office (USER) or company (COMPANY) accounts only */
  accountType: z.enum(['USER', 'COMPANY']).optional(),
  format: z.enum(['json', 'csv']).default('json'),
});

type Filters = z.output<typeof filters>;

function stamp(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
}

/** Registers a report endpoint returning JSON, or CSV with `?format=csv`. */
function report<T>(
  path: string,
  summary: string,
  response: ZodTypeAny,
  load: (f: Filters) => Promise<T>,
  csv: (data: T) => { headers: string[]; rows: (string | number | null | undefined)[][] },
) {
  m.route({
    method: 'get',
    path,
    summary: `${summary} (JSON, or CSV with ?format=csv)`,
    access: { all: ['expense.reports.view'] },
    query: filters,
    response,
    handler: async ({ res, query }) => {
      const data = await load(query);
      if (query.format === 'csv') {
        const { headers, rows } = csv(data);
        sendCsv(res as Response, `cimes-${path.slice(1)}-${stamp()}.csv`, toCsv(headers, rows));
        return;
      }
      ok(res, data);
    },
  });
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : '');

report(
  '/by-user',
  'Spend by submitter',
  z.array(
    z.object({
      userId: z.string(),
      fullName: z.string(),
      username: z.string(),
      count: z.number(),
      total: z.string(),
    }),
  ),
  r.byUser,
  (d) => ({
    headers: ['Submitter', 'Username', 'Count', 'Total (LKR)'],
    rows: d.map((x) => [x.fullName, x.username, x.count, x.total]),
  }),
);

report(
  '/by-project',
  'Spend by project',
  z.array(
    z.object({
      projectId: z.string().nullable(),
      code: z.string(),
      name: z.string(),
      client: z.string().nullable(),
      count: z.number(),
      total: z.string(),
    }),
  ),
  r.byProject,
  (d) => ({
    headers: ['Project code', 'Project', 'Client', 'Count', 'Total (LKR)'],
    rows: d.map((x) => [x.code, x.name, x.client, x.count, x.total]),
  }),
);

const catLine = z.object({
  categoryId: z.string(),
  code: z.string(),
  name: z.string(),
  count: z.number(),
  total: z.string(),
});
report(
  '/by-category',
  'Spend by category (sub-categories rolled up)',
  z.array(catLine.extend({ children: z.array(catLine) })),
  r.byCategory,
  (d) => ({
    headers: ['Category', 'Sub-category', 'Code', 'Count', 'Total (LKR)'],
    rows: d.flatMap((c) => [
      [c.name, '', c.code, c.count, c.total],
      ...c.children.map((ch) => [c.name, ch.name, ch.code, ch.count, ch.total]),
    ]),
  }),
);

report(
  '/by-status',
  'Counts and totals by status',
  z.array(z.object({ status: expenseStatus, count: z.number(), total: z.string() })),
  r.byStatus,
  (d) => ({ headers: ['Status', 'Count', 'Total (LKR)'], rows: d.map((x) => [x.status, x.count, x.total]) }),
);

const stat = z.object({
  count: z.number(),
  avgHours: z.number().nullable(),
  medianHours: z.number().nullable(),
  p90Hours: z.number().nullable(),
});
report(
  '/turnaround',
  'Approval turnaround time (hours)',
  z.object({ overall: stat, byLevel: z.array(stat.extend({ level: z.string() })) }),
  r.turnaround,
  (d) => ({
    headers: ['Scope', 'Count', 'Average (h)', 'Median (h)', 'P90 (h)'],
    rows: [
      [
        'Overall (submit → approved)',
        d.overall.count,
        d.overall.avgHours,
        d.overall.medianHours,
        d.overall.p90Hours,
      ],
      ...d.byLevel.map((l) => [`Level ${l.level}`, l.count, l.avgHours, l.medianHours, l.p90Hours]),
    ],
  }),
);

report(
  '/unpaid',
  'Approved but unpaid, with age',
  z.array(
    z.object({
      id: z.string(),
      referenceNo: z.string().nullable(),
      approvedAt: z.string().datetime().nullable(),
      ageDays: z.number(),
      submittedBy: z.string(),
      payeeName: z.string(),
      project: z.string().nullable(),
      category: z.string(),
      requestType: z.string(),
      paymentSource: z.string(),
      bankAccount: z.string().nullable(),
      amount: z.string(),
      currency: z.string(),
      amountLkr: z.string(),
      status: expenseStatus,
      paidAmount: z.string(),
      remainingAmount: z.string(),
      remainingLkr: z.string(),
      version: z.number(),
    }),
  ),
  r.unpaid,
  (d) => ({
    headers: [
      'Reference no.',
      'Approved at',
      'Age (days)',
      'Submitted by',
      'Payee',
      'Project',
      'Category',
      'Type',
      'Paid from',
      'Account',
      'Currency',
      'Amount',
      'Amount (LKR)',
      'Paid so far',
      'Still to pay',
      'Still to pay (LKR)',
    ],
    rows: d.map((x) => [
      x.referenceNo,
      iso(x.approvedAt),
      x.ageDays,
      x.submittedBy,
      x.payeeName,
      x.project,
      x.category,
      x.requestType,
      x.paymentSource === 'USER_ACCOUNT' ? 'Office account' : 'Company account',
      x.bankAccount,
      x.currency,
      x.amount,
      x.amountLkr,
      x.paidAmount,
      x.remainingAmount,
      x.remainingLkr,
    ]),
  }),
);

report(
  '/paid-register',
  'Paid register: one row per payment (reference no., date, bank, slip/txn no.)',
  z.array(
    z.object({
      id: z.string(),
      paymentId: z.string(),
      /** The payment covers only a part of the request */
      partPayment: z.boolean(),
      referenceNo: z.string().nullable(),
      paidAt: z.string().datetime().nullable(),
      bankName: z.string(),
      accountRef: z.string().nullable(),
      requestType: z.string(),
      slipOrTxnNo: z.string(),
      amount: z.string(),
      currency: z.string(),
      amountLkr: z.string(),
      paidAmount: z.string(),
      paidCurrency: z.string(),
      exchangeRate: z.string().nullable(),
      payeeName: z.string(),
      submittedBy: z.string(),
      project: z.string().nullable(),
      category: z.string(),
    }),
  ),
  r.paidRegister,
  (d) => ({
    headers: [
      'Reference no.',
      'Type',
      'Paid at',
      'Bank',
      'Account',
      'Slip / Txn no.',
      'Currency',
      'Amount',
      'Amount (LKR)',
      'Debited',
      'Debited currency',
      'Rate (LKR per USD)',
      'Payee',
      'Submitted by',
      'Project',
      'Category',
      'Part payment',
    ],
    rows: d.map((x) => [
      x.referenceNo,
      x.requestType,
      iso(x.paidAt),
      x.bankName,
      x.accountRef,
      x.slipOrTxnNo,
      x.currency,
      x.amount,
      x.amountLkr,
      x.paidAmount,
      x.paidCurrency,
      x.exchangeRate,
      x.payeeName,
      x.submittedBy,
      x.project,
      x.category,
      x.partPayment ? 'Yes' : '',
    ]),
  }),
);

report(
  '/vat',
  'VAT bills: paid expenses marked as VAT bills, with their VAT (18% of the bill) and LKR totals',
  z.object({
    totals: z.object({ count: z.number(), bills: z.string(), vat: z.string(), net: z.string() }),
    rows: z.array(
      z.object({
        id: z.string(),
        referenceNo: z.string().nullable(),
        paidAt: z.string().datetime().nullable(),
        expenseDate: z.string(),
        payeeName: z.string(),
        description: z.string(),
        submittedBy: z.string(),
        paidFrom: z.string(),
        slipOrTxnNo: z.string(),
        project: z.string().nullable(),
        category: z.string(),
        amount: z.string(),
        currency: z.string(),
        amountLkr: z.string(),
        vatAmount: z.string(),
        vatAmountLkr: z.string(),
      }),
    ),
  }),
  r.vatBills,
  (d) => ({
    headers: [
      'Reference no.',
      'Paid at',
      'Bill date',
      'Payee',
      'Description',
      'Project',
      'Category',
      'Raised by',
      'Paid from',
      'Slip / Txn no.',
      'Currency',
      'Bill amount',
      'VAT (18%)',
      'Bill amount (LKR)',
      'VAT (LKR)',
    ],
    rows: [
      ...d.rows.map((x) => [
        x.referenceNo,
        iso(x.paidAt),
        x.expenseDate,
        x.payeeName,
        x.description,
        x.project,
        x.category,
        x.submittedBy,
        x.paidFrom,
        x.slipOrTxnNo,
        x.currency,
        x.amount,
        x.vatAmount,
        x.amountLkr,
        x.vatAmountLkr,
      ]),
      ['Total', '', '', '', '', '', '', '', '', '', '', '', '', d.totals.bills, d.totals.vat],
    ],
  }),
);

report(
  '/adjustments',
  'Posted adjustments: bank charges (debit) and interest (credit)',
  z.object({
    totals: z.object({ debit: z.string(), credit: z.string(), net: z.string() }),
    rows: z.array(
      z.object({
        id: z.string(),
        referenceNo: z.string().nullable(),
        statementDate: z.string(),
        account: z.string(),
        accountType: z.enum(['USER', 'COMPANY']),
        direction: z.enum(['DEBIT', 'CREDIT']),
        category: z.string(),
        description: z.string(),
        submittedBy: z.string(),
        amount: z.string(),
        currency: z.string(),
        amountLkr: z.string(),
      }),
    ),
  }),
  r.adjustments,
  (d) => ({
    headers: [
      'Reference no.',
      'Statement date',
      'Account',
      'Account type',
      'Direction',
      'Category',
      'Description',
      'Raised by',
      'Currency',
      'Amount',
      'Amount (LKR)',
    ],
    rows: d.rows.map((x) => [
      x.referenceNo,
      x.statementDate,
      x.account,
      x.accountType === 'USER' ? 'Office' : 'Company',
      x.direction === 'DEBIT' ? 'Money out' : 'Money in',
      x.category,
      x.description,
      x.submittedBy,
      x.currency,
      x.amount,
      x.amountLkr,
    ]),
  }),
);

const KIND_LABEL = {
  TOP_UP_IN: 'Top-up received',
  TOP_UP_OUT: 'Top-up sent',
  TRANSFER_IN: 'Transfer in',
  TRANSFER_OUT: 'Transfer out',
  EXPENSE: 'Expense',
  INCOME: 'Project income',
  CREDIT: 'Interest / credit',
  CHARGE: 'Bank charge',
} as const;
const balanceLine = z.object({
  opening: z.string(),
  moneyIn: z.string(),
  moneyOut: z.string(),
  closing: z.string(),
});
report(
  '/account-balances',
  'Account balances: balance at the start of the period, money in, money out and closing balance per office and company account, with every movement (paid/posted only). Each account is in its own currency.',
  z.object({
    /** LKR accounts only */
    totals: balanceLine.extend({ currency: z.string() }),
    /** One total per currency (LKR and USD are never added together) */
    totalsByCurrency: z.array(balanceLine.extend({ currency: z.string() })),
    accounts: z.array(
      balanceLine.extend({
        accountId: z.string(),
        account: z.string(),
        accountType: z.enum(['USER', 'COMPANY']),
        currency: z.string(),
        bankName: z.string(),
      }),
    ),
    rows: z.array(
      z.object({
        id: z.string(),
        referenceNo: z.string().nullable(),
        date: z.string(),
        accountId: z.string(),
        account: z.string(),
        accountType: z.enum(['USER', 'COMPANY']),
        currency: z.string(),
        kind: z.enum([
          'TOP_UP_IN',
          'TOP_UP_OUT',
          'TRANSFER_IN',
          'TRANSFER_OUT',
          'EXPENSE',
          'INCOME',
          'CREDIT',
          'CHARGE',
        ]),
        direction: z.enum(['IN', 'OUT']),
        description: z.string(),
        category: z.string(),
        project: z.string().nullable(),
        submittedBy: z.string(),
        slipOrTxnNo: z.string().nullable(),
        amount: z.string(),
      }),
    ),
  }),
  r.accountBalances,
  (d) => ({
    headers: [
      'Account',
      'Account type',
      'Bank',
      'Currency',
      'Opening',
      'Money in',
      'Money out',
      'Closing',
      '',
      'Reference no.',
      'Date',
      'Account',
      'Currency',
      'Movement',
      'Details',
      'Category',
      'Project',
      'Raised by',
      'Slip / Txn no.',
      'In',
      'Out',
    ],
    rows: [
      ...d.accounts.map((a) => [
        a.account,
        a.accountType === 'USER' ? 'Office' : 'Company',
        a.bankName,
        a.currency,
        a.opening,
        a.moneyIn,
        a.moneyOut,
        a.closing,
      ]),
      ...d.totalsByCurrency.map((t) => [
        `Total (${t.currency})`,
        '',
        '',
        t.currency,
        t.opening,
        t.moneyIn,
        t.moneyOut,
        t.closing,
      ]),
      ...d.rows.map((x) => [
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        x.referenceNo,
        x.date,
        x.account,
        x.currency,
        KIND_LABEL[x.kind],
        x.description,
        x.category,
        x.project,
        x.submittedBy,
        x.slipOrTxnNo,
        x.direction === 'IN' ? x.amount : '',
        x.direction === 'OUT' ? x.amount : '',
      ]),
    ],
  }),
);

report(
  '/income',
  'Project income: posted money received per project, with the LKR total',
  z.object({
    totals: z.object({ count: z.number(), total: z.string() }),
    rows: z.array(
      z.object({
        id: z.string(),
        referenceNo: z.string().nullable(),
        date: z.string(),
        project: z.string().nullable(),
        projectName: z.string().nullable(),
        receivedFrom: z.string(),
        category: z.string(),
        account: z.string(),
        description: z.string(),
        submittedBy: z.string(),
        amount: z.string(),
        currency: z.string(),
        exchangeRate: z.string().nullable(),
        amountLkr: z.string(),
      }),
    ),
  }),
  r.income,
  (d) => ({
    headers: [
      'Reference no.',
      'Date received',
      'Project code',
      'Project',
      'Received from',
      'Category',
      'Account',
      'Description',
      'Recorded by',
      'Currency',
      'Amount',
      'Rate (LKR per USD)',
      'Amount (LKR)',
    ],
    rows: [
      ...d.rows.map((x) => [
        x.referenceNo,
        x.date,
        x.project,
        x.projectName,
        x.receivedFrom,
        x.category,
        x.account,
        x.description,
        x.submittedBy,
        x.currency,
        x.amount,
        x.exchangeRate,
        x.amountLkr,
      ]),
      ['Total', '', '', '', '', '', '', '', '', '', '', '', d.totals.total],
    ],
  }),
);

const projectLine = z.object({ income: z.string(), spend: z.string(), net: z.string() });
report(
  '/project-summary',
  'Income vs spend by project (LKR): posted income, approved/paid spend and the difference',
  z.object({
    totals: projectLine,
    rows: z.array(
      projectLine.extend({
        projectId: z.string(),
        code: z.string(),
        name: z.string(),
        client: z.string().nullable(),
      }),
    ),
  }),
  r.projectSummary,
  (d) => ({
    headers: ['Project code', 'Project', 'Client', 'Income (LKR)', 'Spend (LKR)', 'Net (LKR)'],
    rows: [
      ...d.rows.map((x) => [x.code, x.name, x.client, x.income, x.spend, x.net]),
      ['Total', '', '', d.totals.income, d.totals.spend, d.totals.net],
    ],
  }),
);

export const reportsRoutes = m;

// ── Director dashboard ──
const dash = createModuleRouter('/dashboard', 'Dashboard');
const sc = z.object({ count: z.number(), total: z.string() });

dash.route({
  method: 'get',
  path: '/director',
  summary: 'Director dashboard: KPIs, trends and items needing my approval',
  access: { all: ['dashboard.director.view'] },
  response: z.object({
    kpis: z.object({
      pendingMine: sc,
      pendingAll: sc,
      approvedThisMonth: sc,
      paidThisMonth: sc,
      awaitingPayment: sc,
    }),
    monthlyTrend: z.array(z.object({ month: z.string(), approved: z.string(), paid: z.string() })),
    spendByCategory: z.array(
      z.object({ categoryId: z.string(), code: z.string(), name: z.string(), total: z.string() }),
    ),
    spendByProject: z.array(
      z.object({ projectId: z.string().nullable(), code: z.string(), name: z.string(), total: z.string() }),
    ),
    needsMyApproval: z.array(expenseSummarySchema),
  }),
  handler: async ({ res, auth }) => ok(res, await r.directorDashboard(auth)),
});

export const dashboardRoutes = dash;
