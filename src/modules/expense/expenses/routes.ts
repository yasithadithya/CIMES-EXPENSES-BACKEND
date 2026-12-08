import { z } from 'zod';
import { createModuleRouter, created, idParams, moneyInput, ok, paginated } from '../../../core/http';
import { rateInput } from '../currency';
import { recordPayment } from '../payments/service';
import { unpaid } from '../reports/service';
import {
  actionBody,
  cancelBody,
  createExpenseBody,
  expenseDetailSchema,
  expenseStatus,
  expenseSummarySchema,
  listAllQuery,
  listMineQuery,
  requiredCommentBody,
  updateExpenseBody,
  versionBody,
} from './schemas';
import * as expenses from './service';

const m = createModuleRouter('/expenses', 'Expenses');

m.route({
  method: 'get',
  path: '/mine',
  summary: "List the caller's own expenses",
  access: { any: ['expense.view.own', 'expense.create', 'expense.create.anyAccount'] },
  query: listMineQuery,
  response: expenseSummarySchema,
  paginated: true,
  handler: async ({ res, query, auth }) => {
    const { rows, total } = await expenses.list(query, auth.user.id);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

m.route({
  method: 'get',
  path: '/mine/summary',
  summary: "Counts and totals of the caller's own expenses by status",
  access: { any: ['expense.view.own', 'expense.create', 'expense.create.anyAccount'] },
  response: z.array(z.object({ status: expenseStatus, count: z.number().int(), total: z.string() })),
  handler: async ({ res, auth }) => ok(res, await expenses.mySummary(auth.user.id)),
});

m.route({
  method: 'get',
  path: '/',
  summary:
    'List all expenses (filters: status, type, scope, project, category, submitter, dates, amounts, q)',
  access: { all: ['expense.view.all'] },
  query: listAllQuery,
  response: expenseSummarySchema,
  paginated: true,
  handler: async ({ res, query }) => {
    const { rows, total } = await expenses.list(query);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

m.route({
  method: 'get',
  path: '/awaiting-payment',
  summary:
    'Approved expenses (office and company account) and top-ups not yet fully paid (oldest first, with age)',
  access: { all: ['expense.payment.record'] },
  query: z.object({ q: z.string().trim().max(100).optional() }),
  response: z.array(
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
      /** Paid so far / still to pay (request currency), and still to pay in LKR. */
      paidAmount: z.string(),
      remainingAmount: z.string(),
      remainingLkr: z.string(),
      version: z.number(),
    }),
  ),
  handler: async ({ res, query }) => {
    const rows = await unpaid({ dateBasis: 'approvedAt' }, { financeQueue: true });
    const term = query.q?.toLowerCase();
    ok(
      res,
      term
        ? rows.filter((r) =>
            `${r.referenceNo ?? ''} ${r.payeeName} ${r.submittedBy}`.toLowerCase().includes(term),
          )
        : rows,
    );
  },
});

m.route({
  method: 'get',
  path: '/:id',
  summary: 'Get an expense with attachments, approval steps, payment and timeline',
  access: {
    any: [
      'expense.view.own',
      'expense.view.all',
      'expense.create',
      'expense.create.anyAccount',
      'expense.approve',
      'expense.payment.record',
      'account.manage',
      'account.view.all',
    ],
  },
  params: idParams,
  response: expenseDetailSchema,
  handler: async ({ res, params, auth }) => ok(res, await expenses.getDetail(auth, params.id)),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a draft expense (optionally submit immediately)',
  access: { any: ['expense.create', 'expense.create.anyAccount', 'account.manage'] },
  body: createExpenseBody,
  response: expenseDetailSchema,
  handler: async ({ res, body, auth }) => created(res, await expenses.create(auth, body)),
});

m.route({
  method: 'put',
  path: '/:id',
  summary: 'Edit a DRAFT or RETURNED expense (submitter only)',
  access: { any: ['expense.create', 'expense.create.anyAccount', 'account.manage'] },
  params: idParams,
  body: updateExpenseBody,
  response: expenseDetailSchema,
  handler: async ({ res, params, body, auth }) => ok(res, await expenses.update(auth, params.id, body)),
});

m.route({
  method: 'post',
  path: '/:id/submit',
  summary: 'Submit (or resubmit after RETURNED) for approval',
  access: { any: ['expense.create', 'expense.create.anyAccount', 'account.manage'] },
  params: idParams,
  body: versionBody,
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await expenses.submit(auth, params.id, body.version)),
});

m.route({
  method: 'post',
  path: '/:id/withdraw',
  summary: 'Withdraw own DRAFT or RETURNED expense (→ CANCELLED)',
  access: { any: ['expense.create', 'expense.create.anyAccount', 'account.manage'] },
  params: idParams,
  body: versionBody,
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await expenses.discard(auth, params.id, body.version)),
});

m.route({
  method: 'post',
  path: '/:id/approve',
  summary: 'Approve the current level',
  access: { all: ['expense.approve'] },
  params: idParams,
  body: actionBody,
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await expenses.approvalAction(auth, params.id, 'approve', body.version, body.comment)),
});

m.route({
  method: 'post',
  path: '/:id/reject',
  summary: 'Reject (comment required)',
  access: { all: ['expense.approve'] },
  params: idParams,
  body: requiredCommentBody,
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await expenses.approvalAction(auth, params.id, 'reject', body.version, body.comment)),
});

m.route({
  method: 'post',
  path: '/:id/return',
  summary: 'Return to the submitter for changes (comment required)',
  access: { all: ['expense.approve'] },
  params: idParams,
  body: requiredCommentBody,
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await expenses.approvalAction(auth, params.id, 'return', body.version, body.comment)),
});

m.route({
  method: 'post',
  path: '/:id/cancel',
  summary: 'Cancel an APPROVED (unpaid) expense; the reference number is kept',
  access: { all: ['expense.cancel'] },
  params: idParams,
  body: cancelBody,
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await expenses.cancelApproved(auth, params.id, body.version, body.reason)),
});

m.route({
  method: 'post',
  path: '/:id/payment',
  summary:
    'Record a payment of an approved expense or top-up (→ PAID). An expense may be paid in parts (→ PARTIALLY_PAID until complete). Office-account expenses: the submitter.',
  access: { any: ['expense.payment.record', 'expense.create', 'expense.create.anyAccount'] },
  params: idParams,
  body: z.object({
    version: z.number().int().min(0),
    paidAt: z.string().datetime({ offset: true }),
    /** Company account paid from (not needed for office-account expenses) */
    bankAccountId: z.string().uuid().nullable().optional(),
    slipOrTxnNo: z.string().trim().min(2).max(100),
    /** In the request currency. Expenses: at most what is still to pay (less = part payment). Top-ups: the full amount. */
    amount: z
      .union([z.number(), z.string()])
      .transform((v) => (typeof v === 'number' ? v.toString() : v.trim()))
      .refine((s) => /^\d{1,12}(\.\d{1,2})?$/.test(s), 'Invalid amount'),
    /**
     * LKR per 1 USD. Required when the request currency differs from the paying account's currency,
     * and for every USD request (it fixes the LKR value at the actual rate).
     */
    exchangeRate: rateInput.nullable().optional(),
    /** What left the account, in its currency, when it differs from the request currency (defaults to amount ÷/× rate). */
    accountAmount: moneyInput.nullable().optional(),
    slipFileId: z.string().uuid().nullable().optional(),
    /**
     * The bank's fee for this payment, in the paying account's currency. Posted automatically as a linked
     * "Bank charges" entry on the paying account (no separate approval).
     */
    bankCharge: moneyInput.nullable().optional(),
    /** Expenses only: the bill is a VAT bill (VAT = whole bill × 18/118, as bills include VAT; kept once for the VAT bills report). */
    isVat: z.boolean().optional(),
  }),
  response: expenseDetailSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) => {
    await recordPayment(auth, params.id, body);
    ok(res, await expenses.getDetail(auth, params.id));
  },
});

export const expensesRoutes = m;
