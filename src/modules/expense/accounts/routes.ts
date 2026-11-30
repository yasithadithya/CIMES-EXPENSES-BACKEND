import { z } from 'zod';
import {
  createModuleRouter,
  created,
  dateOnly,
  idParams,
  moneyInput,
  moneyInputSigned,
  ok,
  queryBoolean,
} from '../../../core/http';
import { actorFrom } from '../../audit';
import { currencySchema } from '../currency';
import * as accounts from './service';

const m = createModuleRouter('/accounts', 'Bank accounts');

const accountType = z.enum(['USER', 'COMPANY']);
const requestType = z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME']);
const direction = z.enum(['DEBIT', 'CREDIT']);

const holder = z.object({
  id: z.string().uuid(),
  fullName: z.string(),
  username: z.string(),
  assignedAt: z.string().datetime(),
});

export const accountSchema = z.object({
  id: z.string().uuid(),
  type: accountType,
  name: z.string(),
  bankName: z.string(),
  branch: z.string().nullable(),
  accountNumber: z.string(),
  accountName: z.string(),
  /** LKR | USD. Balances and the ledger are in this currency. */
  currency: z.string(),
  openingBalance: z.string(),
  openingDate: z.string(),
  /** Standard bank charge per transfer / payment, in the account's currency (prefills the charge box). */
  transferCharge: z.string().nullable(),
  notes: z.string().nullable(),
  isActive: z.boolean(),
  /** True once the account has requests or payments (its currency can no longer change). */
  inUse: z.boolean(),
  holders: z.array(holder),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const totalsSchema = z.object({
  openingBalance: z.string(),
  /** Opening balance + paid top-ups received − paid expenses ± posted adjustments ± posted transfers − payments made from the account */
  balance: z.string(),
  /** Expenses / debit adjustments / transfers out pending approval or approved but not yet paid */
  committed: z.string(),
  /** balance − committed */
  available: z.string(),
  /** Top-ups, transfers in and project income, pending approval or approved but not yet transferred */
  incoming: z.string(),
});

const accountBody = z.object({
  name: z.string().trim().min(2).max(100),
  bankName: z.string().trim().min(2).max(100),
  branch: z.string().trim().max(100).nullable().optional(),
  accountNumber: z.string().trim().min(3).max(40),
  accountName: z.string().trim().min(2).max(150),
  /** USD is allowed for company accounts only; fixed once the account is used. */
  currency: currencySchema.default('LKR'),
  openingBalance: moneyInputSigned.default('0'),
  openingDate: dateOnly,
  /** Standard bank charge per transfer / payment, in the account's currency (leave empty for none). */
  transferCharge: moneyInput.nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

const VIEW_ACCESS = { any: ['account.view.all', 'account.manage'] } as const;

m.route({
  method: 'get',
  path: '/',
  summary: 'List bank accounts with holders and balances',
  access: { any: [...VIEW_ACCESS.any] },
  query: z.object({ type: accountType.optional(), isActive: queryBoolean.optional() }),
  response: z.array(accountSchema.extend({ totals: totalsSchema })),
  handler: async ({ res, query }) => ok(res, await accounts.list(query)),
});

m.route({
  method: 'get',
  path: '/options',
  summary: 'Active accounts for pickers (payments, top-ups, adjustments, transfers, income)',
  // expense.create: staff choose where to transfer money from their own office account.
  access: {
    any: [
      'account.manage',
      'account.view.all',
      'expense.payment.record',
      'expense.create',
      'expense.create.anyAccount',
    ],
  },
  query: z.object({ type: accountType.optional() }),
  response: z.array(
    z.object({
      id: z.string().uuid(),
      type: accountType,
      name: z.string(),
      bankName: z.string(),
      accountNumber: z.string(),
      currency: z.string(),
      transferCharge: z.string().nullable(),
      holders: z.array(z.string()),
      /** Office accounts, for Finance only: what can still be spent. */
      available: z.string().nullable(),
    }),
  ),
  handler: async ({ res, query, auth }) => ok(res, await accounts.options(query.type, auth)),
});

m.route({
  method: 'get',
  path: '/mine',
  summary: "The caller's office account with balance (null when none is assigned)",
  access: { any: ['expense.create', 'expense.view.own'] },
  response: accountSchema.extend({ totals: totalsSchema }).nullable(),
  handler: async ({ res, auth }) => ok(res, await accounts.mine(auth.user.id)),
});

m.route({
  method: 'get',
  path: '/:id',
  summary: 'Account summary and ledger (holders, account.view.all, account.manage)',
  access: { any: ['expense.create', 'expense.view.own', 'account.view.all', 'account.manage'] },
  params: idParams,
  response: z.object({
    account: accountSchema,
    totals: totalsSchema,
    entries: z.array(
      z.object({
        id: z.string().uuid(),
        date: z.string().datetime().nullable(),
        referenceNo: z.string().nullable(),
        requestType,
        adjustmentDirection: direction.nullable(),
        category: z.string(),
        description: z.string(),
        payeeName: z.string(),
        submittedBy: z.string(),
        /** In the account's currency */
        debit: z.string().nullable(),
        credit: z.string().nullable(),
        balance: z.string(),
        /** Set when the request was in another currency than the account (e.g. an LKR top-up sent from a USD account) */
        original: z
          .object({ amount: z.string(), currency: z.string(), exchangeRate: z.string().nullable() })
          .nullable(),
      }),
    ),
    open: z.array(
      z.object({
        id: z.string().uuid(),
        referenceNo: z.string().nullable(),
        requestType,
        adjustmentDirection: direction.nullable(),
        status: z.enum(['PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_PAID']),
        category: z.string(),
        description: z.string(),
        submittedBy: z.string(),
        /** Still to pay, in the account's currency (the LKR value for a USD expense from an office account) */
        amount: z.string(),
        /** True for money expected in (top-ups, transfers and income received, credits); false for commitments out. */
        incoming: z.boolean(),
        createdAt: z.string().datetime(),
      }),
    ),
  }),
  handler: async ({ res, params, auth }) => ok(res, await accounts.detail(auth, params.id)),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a bank account',
  access: { all: ['account.manage'] },
  body: accountBody.extend({ type: accountType }),
  response: accountSchema,
  handler: async ({ res, body, auth }) => created(res, await accounts.create(body, actorFrom(auth))),
});

m.route({
  method: 'put',
  path: '/:id',
  summary: 'Update a bank account (type cannot change)',
  access: { all: ['account.manage'] },
  params: idParams,
  body: accountBody,
  response: accountSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await accounts.update(params.id, body, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/:id/active',
  summary: 'Activate or deactivate an account',
  access: { all: ['account.manage'] },
  params: idParams,
  body: z.object({ isActive: z.boolean() }),
  response: accountSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await accounts.setActive(params.id, body.isActive, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/:id/assign',
  summary: "Assign an office account to a user (releases the user's previous account)",
  access: { all: ['account.manage'] },
  params: idParams,
  body: z.object({ userId: z.string().uuid() }),
  response: accountSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await accounts.assign(params.id, body.userId, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/:id/unassign',
  summary: 'Remove a user from an office account',
  access: { all: ['account.manage'] },
  params: idParams,
  body: z.object({ userId: z.string().uuid() }),
  response: accountSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await accounts.unassign(params.id, body.userId, actorFrom(auth))),
});

export const accountsRoutes = m;
