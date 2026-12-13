import type { Response } from 'express';
import { z, type ZodTypeAny } from 'zod';
import {
  buildWorkbook,
  createModuleRouter,
  dateOnly,
  ok,
  sendCsv,
  sendXlsx,
  sheetToCsv,
  toCsv,
  type SheetColumn,
  type SheetRow,
  type SheetSpec,
} from '../../../core/http';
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
  /** xlsx: Excel workbook (summary plus each expense); csv: the same sheets as one CSV */
  format: z.enum(['json', 'xlsx', 'csv']).default('json'),
});

type Filters = z.output<typeof filters>;

const colomboDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' });
const colomboDateTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Colombo',
  dateStyle: 'medium',
  timeStyle: 'short',
});
const shortDate = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));

function stamp(): string {
  return colomboDate.format(new Date());
}

const BASIS = { expenseDate: 'expense date', approvedAt: 'approval date', paidAt: 'payment date' } as const;

/** Heading lines of an export: the period, the filters in words and when it was made. */
async function headingNotes(f: Filters, datedBy: string | null | undefined): Promise<string[]> {
  const notes: string[] = [];
  if (f.from || f.to) {
    const range = `${f.from ? shortDate(f.from) : 'Start'} to ${f.to ? shortDate(f.to) : 'today'}`;
    notes.push(`Period: ${range}${datedBy ? `, by ${datedBy}` : ''}`);
  }
  notes.push(...(await r.describeFilters(f)));
  notes.push(`Generated ${colomboDateTime.format(new Date())} (Asia/Colombo)`);
  return notes;
}

interface ReportOptions<T> {
  /** Title at the top of every sheet. */
  title: string;
  /** What the period applies to; omitted: the date basis chosen. Null: the report has no period. */
  datedBy?: (f: Filters) => string | null;
  load: (f: Filters) => Promise<T>;
  sheets: (data: T) => SheetSpec[];
}

/** Registers a report endpoint returning JSON, an Excel workbook with `?format=xlsx`, or CSV with `?format=csv`. */
function report<T>(path: string, summary: string, response: ZodTypeAny, o: ReportOptions<T>) {
  m.route({
    method: 'get',
    path,
    summary: `${summary} (JSON, Excel with ?format=xlsx, or CSV with ?format=csv)`,
    access: { all: ['expense.reports.view'] },
    query: filters,
    response,
    handler: async ({ res, query }) => {
      const data = await o.load(query);
      if (query.format === 'json') {
        ok(res, data);
        return;
      }
      const sheets = o.sheets(data);
      const name = `cimes-${path.slice(1)}-${stamp()}`;
      if (query.format === 'csv') {
        // One CSV: the sheets one after the other, each under its name.
        const parts = sheets.map((s) => {
          const { headers, rows } = sheetToCsv(s);
          return sheets.length > 1 ? toCsv([s.name], [[], headers, ...rows]) : toCsv(headers, rows);
        });
        sendCsv(res as Response, `${name}.csv`, parts.join('\r\n\r\n'));
        return;
      }
      const datedBy = o.datedBy ? o.datedBy(query) : BASIS[query.dateBasis];
      const body = await buildWorkbook({ title: o.title, notes: await headingNotes(query, datedBy), sheets });
      sendXlsx(res as Response, `${name}.xlsx`, body);
    },
  });
}

// ───────────── Shared pieces ─────────────

const STATUS_LABEL: Record<z.infer<typeof expenseStatus>, string> = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Pending approval',
  RETURNED: 'Returned',
  APPROVED: 'Approved',
  PARTIALLY_PAID: 'Partially paid',
  PAID: 'Paid',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};
const TYPE_LABEL: Record<string, string> = {
  EXPENSE: 'Expense',
  ADJUSTMENT: 'Bank charge',
  TOP_UP: 'Top-up',
  TRANSFER: 'Transfer',
  INCOME: 'Income',
};
const SOURCE_LABEL = { USER_ACCOUNT: 'Office account', MAIN_ACCOUNT: 'Company account' } as const;

const num = (v: string | number | null | undefined) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const sumOf = <X>(rows: X[], pick: (x: X) => string | number | null | undefined) =>
  Math.round(rows.reduce((a, x) => a + num(pick(x)), 0) * 100) / 100;

/** A total row: label in the first column, values placed at the given column indexes. */
function totalRow(width: number, label: string, values: Record<number, string | number>, role: SheetRow['role'] = 'total'): SheetRow {
  const cells: SheetRow['cells'] = Array.from({ length: width }, () => null);
  cells[0] = label;
  for (const [i, v] of Object.entries(values)) cells[Number(i)] = v;
  return { cells, role };
}

const spendItem = z.object({
  id: z.string(),
  referenceNo: z.string().nullable(),
  expenseDate: z.string(),
  approvedAt: z.string().datetime().nullable(),
  paidAt: z.string().datetime().nullable(),
  payeeName: z.string(),
  description: z.string(),
  submittedBy: z.string(),
  project: z.string().nullable(),
  category: z.string(),
  requestType: z.string(),
  status: expenseStatus,
  currency: z.string(),
  amount: z.string(),
  amountLkr: z.string(),
  /** Only a part of a request split over several projects or categories */
  split: z.boolean(),
});

const ITEM_COLUMNS: SheetColumn[] = [
  { header: 'Reference no.', width: 16 },
  { header: 'Expense date', type: 'date' },
  { header: 'Approved on', type: 'date' },
  { header: 'Paid on', type: 'date' },
  { header: 'Type', width: 12 },
  { header: 'Payee', width: 24 },
  { header: 'Description', width: 36 },
  { header: 'Project', width: 12 },
  { header: 'Category', width: 20 },
  { header: 'Raised by', width: 20 },
  { header: 'Status', width: 15 },
  { header: 'Split', width: 7 },
  { header: 'Currency', width: 9 },
  { header: 'Amount', type: 'money' },
  { header: 'Amount (LKR)', type: 'money' },
];
const LKR_COL = ITEM_COLUMNS.length - 1;

function itemCells(x: r.SpendItem): SheetRow['cells'] {
  return [
    x.referenceNo ?? '(no reference yet)',
    x.expenseDate,
    x.approvedAt,
    x.paidAt,
    TYPE_LABEL[x.requestType] ?? x.requestType,
    x.payeeName,
    x.description,
    x.project,
    x.category,
    x.submittedBy,
    STATUS_LABEL[x.status],
    x.split ? 'Part' : '',
    x.currency,
    x.amount,
    x.amountLkr,
  ];
}

interface Group {
  heading: string;
  count: number;
  total: string;
  items: r.SpendItem[];
}

/**
 * The breakdown sheet: each group (category, project, person or status) as a heading, every expense under it,
 * and its subtotal, then the grand total. Subtotals are the report's own totals, so they match the summary.
 */
function breakdownSheet(groups: Group[], noun: string): SheetSpec {
  const width = ITEM_COLUMNS.length;
  const rows: SheetRow[] = [];
  for (const g of groups) {
    rows.push(totalRow(width, `${g.heading}  ·  ${g.count} ${g.count === 1 ? 'request' : 'requests'}`, {}, 'group'));
    rows.push(...g.items.map((x) => ({ cells: itemCells(x) })));
    rows.push(totalRow(width, `Total ${g.heading}`, { [LKR_COL]: g.total }, 'subtotal'));
  }
  rows.push(
    totalRow(width, `Grand total (${groups.length} ${noun})`, { [LKR_COL]: sumOf(groups, (g) => g.total) }),
  );
  return {
    name: 'Breakdown',
    notes: [
      'Every expense under its total. "Part" in the Split column: only this part of a request split over several projects or categories is counted here.',
    ],
    columns: ITEM_COLUMNS,
    rows,
  };
}

// ───────────── Spend summaries, with each expense ─────────────

report(
  '/by-user',
  'Spend by submitter, with each expense',
  z.array(
    z.object({
      userId: z.string(),
      fullName: z.string(),
      username: z.string(),
      count: z.number(),
      total: z.string(),
      items: z.array(spendItem),
    }),
  ),
  {
    title: 'Spend by person',
    load: (f) => r.byUser(f, { items: true }),
    sheets: (d) => [
      {
        name: 'Summary',
        columns: [
          { header: 'Raised by', width: 26 },
          { header: 'Username', width: 18 },
          { header: 'Requests', type: 'int', width: 10 },
          { header: 'Total (LKR)', type: 'money', width: 18 },
        ],
        rows: [
          ...d.map((x) => ({ cells: [x.fullName, x.username, x.count, x.total] })),
          totalRow(4, 'Total', { 2: sumOf(d, (x) => x.count), 3: sumOf(d, (x) => x.total) }),
        ],
      },
      breakdownSheet(
        d.map((x) => ({ heading: x.fullName, count: x.count, total: x.total, items: x.items ?? [] })),
        'people',
      ),
    ],
  },
);

report(
  '/by-project',
  'Spend by project, with each expense',
  z.array(
    z.object({
      projectId: z.string().nullable(),
      code: z.string(),
      name: z.string(),
      client: z.string().nullable(),
      count: z.number(),
      total: z.string(),
      items: z.array(spendItem),
    }),
  ),
  {
    title: 'Spend by project',
    load: (f) => r.byProject(f, { items: true }),
    sheets: (d) => [
      {
        name: 'Summary',
        columns: [
          { header: 'Project code', width: 14 },
          { header: 'Project', width: 30 },
          { header: 'Client', width: 24 },
          { header: 'Requests', type: 'int', width: 10 },
          { header: 'Total (LKR)', type: 'money', width: 18 },
        ],
        rows: [
          ...d.map((x) => ({ cells: [x.code, x.name, x.client, x.count, x.total] })),
          totalRow(5, 'Total', { 3: sumOf(d, (x) => x.count), 4: sumOf(d, (x) => x.total) }),
        ],
      },
      breakdownSheet(
        d.map((x) => ({ heading: `${x.code} ${x.name}`, count: x.count, total: x.total, items: x.items ?? [] })),
        'projects',
      ),
    ],
  },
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
  'Spend by category (sub-categories rolled up), with each expense',
  z.array(catLine.extend({ children: z.array(catLine), items: z.array(spendItem) })),
  {
    title: 'Spend by category',
    load: (f) => r.byCategory(f, { items: true }),
    sheets: (d) => [
      {
        name: 'Summary',
        notes: ['Sub-categories are listed under their category and included in its total.'],
        columns: [
          { header: 'Category', width: 26 },
          { header: 'Sub-category', width: 26 },
          { header: 'Code', width: 10 },
          { header: 'Requests', type: 'int', width: 10 },
          { header: 'Total (LKR)', type: 'money', width: 18 },
        ],
        rows: [
          ...d.flatMap((c) => [
            { cells: [c.name, '', c.code, c.count, c.total], role: c.children.length ? ('group' as const) : undefined },
            ...c.children.map((ch) => ({ cells: [c.name, ch.name, ch.code, ch.count, ch.total] })),
          ]),
          totalRow(5, 'Total', { 3: sumOf(d, (x) => x.count), 4: sumOf(d, (x) => x.total) }),
        ],
      },
      breakdownSheet(
        d.map((x) => ({ heading: x.name, count: x.count, total: x.total, items: x.items ?? [] })),
        'categories',
      ),
    ],
  },
);

report(
  '/by-status',
  'Counts and totals by status, with each expense',
  z.array(z.object({ status: expenseStatus, count: z.number(), total: z.string(), items: z.array(spendItem) })),
  {
    title: 'Spend by status',
    load: (f) => r.byStatus(f, { items: true }),
    sheets: (d) => [
      {
        name: 'Summary',
        columns: [
          { header: 'Status', width: 20 },
          { header: 'Requests', type: 'int', width: 10 },
          { header: 'Total (LKR)', type: 'money', width: 18 },
        ],
        rows: [
          ...d.map((x) => ({ cells: [STATUS_LABEL[x.status], x.count, x.total] })),
          totalRow(3, 'Total', { 1: sumOf(d, (x) => x.count), 2: sumOf(d, (x) => x.total) }),
        ],
      },
      breakdownSheet(
        d.map((x) => ({ heading: STATUS_LABEL[x.status], count: x.count, total: x.total, items: x.items ?? [] })),
        'statuses',
      ),
    ],
  },
);

// ───────────── Approvals ─────────────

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
  {
    title: 'Time to approve',
    datedBy: () => 'approval date',
    load: r.turnaround,
    sheets: (d) => [
      {
        name: 'Time to approve',
        columns: [
          { header: 'Scope', width: 32 },
          { header: 'Requests', type: 'int', width: 10 },
          { header: 'Average (hours)', type: 'number', width: 16 },
          { header: 'Median (hours)', type: 'number', width: 16 },
          { header: 'P90 (hours)', type: 'number', width: 14 },
        ],
        rows: [
          {
            cells: ['Overall (submit → approved)', d.overall.count, d.overall.avgHours, d.overall.medianHours, d.overall.p90Hours],
            role: 'group',
          },
          ...d.byLevel.map((l) => ({ cells: [`Level ${l.level}`, l.count, l.avgHours, l.medianHours, l.p90Hours] })),
        ],
      },
    ],
  },
);

// ───────────── Payments ─────────────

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
  {
    title: 'Waiting for payment',
    datedBy: (f) => (f.dateBasis === 'expenseDate' ? 'expense date' : 'approval date'),
    load: r.unpaid,
    sheets: (d) => [
      {
        name: 'Waiting for payment',
        columns: [
          { header: 'Reference no.', width: 16 },
          { header: 'Approved on', type: 'date' },
          { header: 'Age (days)', type: 'int', width: 10 },
          { header: 'Raised by', width: 20 },
          { header: 'Payee', width: 24 },
          { header: 'Project', width: 12 },
          { header: 'Category', width: 20 },
          { header: 'Type', width: 10 },
          { header: 'Paid from', width: 16 },
          { header: 'Account', width: 26 },
          { header: 'Status', width: 15 },
          { header: 'Currency', width: 9 },
          { header: 'Amount', type: 'money' },
          { header: 'Amount (LKR)', type: 'money' },
          { header: 'Paid so far', type: 'money' },
          { header: 'Still to pay', type: 'money' },
          { header: 'Still to pay (LKR)', type: 'money' },
        ],
        rows: [
          ...d.map((x) => ({
            cells: [
              x.referenceNo,
              x.approvedAt,
              x.ageDays,
              x.submittedBy,
              x.payeeName,
              x.project,
              x.category,
              TYPE_LABEL[x.requestType] ?? x.requestType,
              SOURCE_LABEL[x.paymentSource as keyof typeof SOURCE_LABEL] ?? x.paymentSource,
              x.bankAccount,
              STATUS_LABEL[x.status],
              x.currency,
              x.amount,
              x.amountLkr,
              x.paidAmount,
              x.remainingAmount,
              x.remainingLkr,
            ],
          })),
          totalRow(17, `Total (${d.length} requests)`, { 13: sumOf(d, (x) => x.amountLkr), 16: sumOf(d, (x) => x.remainingLkr) }),
        ],
      },
    ],
  },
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
  {
    title: 'Paid register',
    datedBy: (f) => (f.dateBasis === 'approvedAt' ? 'approval date' : 'payment date'),
    load: r.paidRegister,
    sheets: (d) => [
      {
        name: 'Paid register',
        columns: [
          { header: 'Reference no.', width: 16 },
          { header: 'Type', width: 10 },
          { header: 'Paid at', type: 'datetime' },
          { header: 'Bank', width: 18 },
          { header: 'Account', width: 18 },
          { header: 'Slip / Txn no.', width: 18 },
          { header: 'Payee', width: 24 },
          { header: 'Raised by', width: 20 },
          { header: 'Project', width: 12 },
          { header: 'Category', width: 20 },
          { header: 'Part payment', width: 8 },
          { header: 'Currency', width: 9 },
          { header: 'Amount', type: 'money' },
          { header: 'Amount (LKR)', type: 'money' },
          { header: 'Debited', type: 'money' },
          { header: 'Debited currency', width: 9 },
          { header: 'Rate (LKR per USD)', type: 'number', width: 12 },
        ],
        rows: [
          ...d.map((x) => ({
            cells: [
              x.referenceNo,
              TYPE_LABEL[x.requestType] ?? x.requestType,
              x.paidAt,
              x.bankName,
              x.accountRef,
              x.slipOrTxnNo,
              x.payeeName,
              x.submittedBy,
              x.project,
              x.category,
              x.partPayment ? 'Yes' : '',
              x.currency,
              x.amount,
              x.amountLkr,
              x.paidAmount,
              x.paidCurrency,
              x.exchangeRate,
            ],
          })),
          totalRow(17, `Total (${d.length} payments)`, { 13: sumOf(d, (x) => x.amountLkr) }),
        ],
      },
    ],
  },
);

report(
  '/vat',
  'VAT bills: paid expenses marked as VAT bills, with their VAT (bill × 18/118) and LKR totals',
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
  {
    title: 'VAT bills',
    datedBy: (f) => BASIS[f.dateBasis],
    load: r.vatBills,
    sheets: (d) => [
      {
        name: 'VAT bills',
        columns: [
          { header: 'Reference no.', width: 16 },
          { header: 'Paid at', type: 'datetime' },
          { header: 'Bill date', type: 'date' },
          { header: 'Payee', width: 24 },
          { header: 'Description', width: 36 },
          { header: 'Project', width: 12 },
          { header: 'Category', width: 20 },
          { header: 'Raised by', width: 20 },
          { header: 'Paid from', width: 24 },
          { header: 'Slip / Txn no.', width: 18 },
          { header: 'Currency', width: 9 },
          { header: 'Bill amount', type: 'money' },
          { header: 'VAT (18%)', type: 'money' },
          { header: 'Bill amount (LKR)', type: 'money' },
          { header: 'VAT (LKR)', type: 'money' },
        ],
        rows: [
          ...d.rows.map((x) => ({
            cells: [
              x.referenceNo,
              x.paidAt,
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
            ],
          })),
          totalRow(15, `Total (${d.totals.count} bills)`, { 13: d.totals.bills, 14: d.totals.vat }),
          totalRow(15, 'Bills without VAT', { 13: d.totals.net }, 'subtotal'),
        ],
      },
    ],
  },
);

// ───────────── Bank accounts ─────────────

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
  {
    title: 'Bank adjustments',
    datedBy: (f) => (f.dateBasis === 'paidAt' ? 'posting date' : 'bank statement date'),
    load: r.adjustments,
    sheets: (d) => [
      {
        name: 'Adjustments',
        columns: [
          { header: 'Reference no.', width: 16 },
          { header: 'Statement date', type: 'date' },
          { header: 'Account', width: 26 },
          { header: 'Account type', width: 11 },
          { header: 'Direction', width: 11 },
          { header: 'Category', width: 20 },
          { header: 'Description', width: 36 },
          { header: 'Raised by', width: 20 },
          { header: 'Currency', width: 9 },
          { header: 'Amount', type: 'money' },
          { header: 'Amount (LKR)', type: 'money' },
        ],
        rows: [
          ...d.rows.map((x) => ({
            cells: [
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
            ],
          })),
          ...(d.rows.some((x) => x.direction === 'DEBIT')
            ? [totalRow(11, 'Total money out (bank charges)', { 10: d.totals.debit }, 'subtotal')]
            : []),
          ...(d.rows.some((x) => x.direction === 'CREDIT')
            ? [totalRow(11, 'Total money in (interest, credits)', { 10: d.totals.credit }, 'subtotal')]
            : []),
          totalRow(11, `Total (${d.rows.length} adjustments, in less out)`, { 10: d.totals.net }),
        ],
      },
    ],
  },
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
        /** The account's balance after this movement, in its currency */
        balance: z.string(),
      }),
    ),
  }),
  {
    title: 'Account statements',
    datedBy: () => 'payment date (statement date for adjustments, transfers and income)',
    load: r.accountBalances,
    sheets: (d) => {
      // One bank-statement style sheet per account: debit (money out), credit (money in) and the balance after
      // each movement, from the balance brought forward to the closing balance.
      const cols: SheetColumn[] = [
        { header: 'Date', type: 'date' },
        { header: 'Reference no.', width: 16 },
        { header: 'Details', width: 44 },
        { header: 'Type', width: 16 },
        { header: 'Category', width: 20 },
        { header: 'Project', width: 12 },
        { header: 'Raised by', width: 20 },
        { header: 'Slip / Txn no.', width: 18 },
        { header: 'Debit (out)', type: 'money' },
        { header: 'Credit (in)', type: 'money' },
        { header: 'Balance', type: 'money', width: 18 },
      ];
      const statements: SheetSpec[] = d.accounts.map((a) => {
        const own = d.rows.filter((x) => x.accountId === a.accountId);
        return {
          name: a.account,
          notes: [
            `${a.account} · ${a.bankName} · ${a.accountType === 'USER' ? 'Office' : 'Company'} account · amounts in ${a.currency}`,
          ],
          columns: cols,
          rows: [
            totalRow(11, 'Balance brought forward', { 10: a.opening }, 'subtotal'),
            ...own.map((x) => ({
              cells: [
                x.date,
                x.referenceNo,
                x.description,
                KIND_LABEL[x.kind],
                x.category,
                x.project,
                x.submittedBy,
                x.slipOrTxnNo,
                x.direction === 'OUT' ? x.amount : null,
                x.direction === 'IN' ? x.amount : null,
                x.balance,
              ],
            })),
            totalRow(11, `Totals and closing balance (${own.length} movements)`, {
              8: a.moneyOut,
              9: a.moneyIn,
              10: a.closing,
            }),
          ],
        };
      });
      return [
        {
          name: 'Summary',
          notes: [
            'Each account is in its own currency; LKR and USD are never added together. Each account has its own statement sheet.',
          ],
          columns: [
            { header: 'Account', width: 30 },
            { header: 'Account type', width: 11 },
            { header: 'Bank', width: 20 },
            { header: 'Currency', width: 9 },
            { header: 'Balance brought forward', type: 'money', width: 18 },
            { header: 'Debits (out)', type: 'money' },
            { header: 'Credits (in)', type: 'money' },
            { header: 'Closing balance', type: 'money', width: 18 },
          ],
          rows: [
            ...d.accounts.map((a) => ({
              cells: [
                a.account,
                a.accountType === 'USER' ? 'Office' : 'Company',
                a.bankName,
                a.currency,
                a.opening,
                a.moneyOut,
                a.moneyIn,
                a.closing,
              ],
            })),
            ...d.totalsByCurrency.map((t) => ({
              cells: [`Total (${t.currency})`, '', '', t.currency, t.opening, t.moneyOut, t.moneyIn, t.closing],
              role: 'total' as const,
            })),
          ],
        },
        ...statements,
      ];
    },
  },
);

// ───────────── Income ─────────────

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
  {
    title: 'Project income',
    datedBy: (f) => (f.dateBasis === 'paidAt' ? 'posting date' : 'date received'),
    load: r.income,
    sheets: (d) => [
      {
        name: 'Income',
        columns: [
          { header: 'Reference no.', width: 16 },
          { header: 'Date received', type: 'date' },
          { header: 'Project code', width: 12 },
          { header: 'Project', width: 26 },
          { header: 'Received from', width: 24 },
          { header: 'Category', width: 20 },
          { header: 'Account', width: 26 },
          { header: 'Description', width: 36 },
          { header: 'Recorded by', width: 20 },
          { header: 'Currency', width: 9 },
          { header: 'Amount', type: 'money' },
          { header: 'Rate (LKR per USD)', type: 'number', width: 12 },
          { header: 'Amount (LKR)', type: 'money' },
        ],
        rows: [
          ...d.rows.map((x) => ({
            cells: [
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
            ],
          })),
          totalRow(13, `Total (${d.totals.count} receipts)`, { 12: d.totals.total }),
        ],
      },
    ],
  },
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
  {
    title: 'Income vs spend by project',
    datedBy: () => 'date received for income, expense date for spend',
    load: r.projectSummary,
    sheets: (d) => [
      {
        name: 'Income vs spend',
        columns: [
          { header: 'Project code', width: 14 },
          { header: 'Project', width: 30 },
          { header: 'Client', width: 24 },
          { header: 'Income (LKR)', type: 'money', width: 18 },
          { header: 'Spend (LKR)', type: 'money', width: 18 },
          { header: 'Net (LKR)', type: 'money', width: 18 },
        ],
        rows: [
          ...d.rows.map((x) => ({ cells: [x.code, x.name, x.client, x.income, x.spend, x.net] })),
          totalRow(6, 'Total', { 3: d.totals.income, 4: d.totals.spend, 5: d.totals.net }),
        ],
      },
    ],
  },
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
