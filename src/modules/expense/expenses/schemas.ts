import { z } from 'zod';
import { dateOnly, moneyInput, paginationQuery, sortQuery } from '../../../core/http';
import { fileSchema } from '../../files';
import { currencySchema, rateInput } from '../currency';

export const expenseStatus = z.enum([
  'DRAFT',
  'PENDING_APPROVAL',
  'RETURNED',
  'APPROVED',
  'PAID',
  'REJECTED',
  'CANCELLED',
]);
export const requestType = z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER']);
export const paymentSource = z.enum(['USER_ACCOUNT', 'MAIN_ACCOUNT']);
export const adjustmentDirection = z.enum(['DEBIT', 'CREDIT']);
export const expenseScope = z.enum(['PROJECT', 'GENERAL']);

/**
 * One input for all request types (checked per type in the service):
 * - EXPENSE: paymentSource, scope/project, category, payee required. USER_ACCOUNT uses the caller's office account.
 * - TOP_UP: bankAccountId = office account to top up (defaults to the caller's own). Category is assigned automatically.
 * - ADJUSTMENT: bankAccountId (defaults to the caller's own), adjustmentDirection, category, proof attachment.
 * - TRANSFER: fromAccountId (defaults to the caller's own office account) → bankAccountId (receiving account),
 *   transfer date, proof attachment. Category is assigned automatically. Posted on final approval.
 * Currency: EXPENSE may be LKR or USD; TOP_UP is always LKR; ADJUSTMENT is in the adjusted account's currency;
 * TRANSFER `amount` is in the sending account's currency (toAmount = what the receiving account gets).
 * exchangeRate (LKR per 1 USD) is required whenever the currency is not LKR, or the two transfer accounts differ.
 */
export const expenseInput = z.object({
  requestType: requestType.default('EXPENSE'),
  paymentSource: paymentSource.nullable().optional(),
  bankAccountId: z.string().uuid().nullable().optional(),
  /** TRANSFER: the account the money leaves. */
  fromAccountId: z.string().uuid().nullable().optional(),
  /**
   * TRANSFER across currencies: the amount the receiving account got, to match its statement to the cent.
   * Must agree with amount × rate within 0.01; computed when left out.
   */
  toAmount: moneyInput.nullable().optional(),
  adjustmentDirection: adjustmentDirection.nullable().optional(),
  scope: expenseScope.default('GENERAL'),
  projectId: z.string().uuid().nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  expenseDate: dateOnly,
  amount: moneyInput,
  currency: currencySchema.default('LKR'),
  exchangeRate: rateInput.nullable().optional(),
  description: z.string().trim().min(3, 'Add a description').max(2000),
  payeeName: z.string().trim().max(200).nullable().optional(),
  payeeDetails: z.string().trim().max(500).nullable().optional(),
  /** READY file IDs to attach (receipts, product photos). Replaces the current attachment set. */
  fileIds: z.array(z.string().uuid()).max(30).default([]),
});

export const createExpenseBody = expenseInput.extend({
  /** Submit immediately after creating the draft. */
  submit: z.boolean().default(false),
});

export const updateExpenseBody = expenseInput.extend({ version: z.number().int().min(0) });

export const versionBody = z.object({ version: z.number().int().min(0) });

export const actionBody = z.object({
  version: z.number().int().min(0),
  comment: z.string().trim().max(1000).optional(),
});

export const requiredCommentBody = z.object({
  version: z.number().int().min(0),
  comment: z.string().trim().min(3, 'A comment is required').max(1000),
});

export const cancelBody = z.object({
  version: z.number().int().min(0),
  reason: z.string().trim().min(3, 'A reason is required').max(1000),
});

const listFilters = {
  ...paginationQuery,
  status: z
    .union([expenseStatus, z.string().regex(/^[A-Z_]+(,[A-Z_]+)*$/)])
    .optional()
    .transform((v) => (v ? (v.split(',') as z.infer<typeof expenseStatus>[]) : undefined))
    .refine((v) => !v || v.every((s) => expenseStatus.safeParse(s).success), 'Unknown status'),
  requestType: requestType.optional(),
  paymentSource: paymentSource.optional(),
  bankAccountId: z.string().uuid().optional(),
  scope: expenseScope.optional(),
  projectId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  minAmount: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/)
    .optional(),
  maxAmount: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/)
    .optional(),
  /** Reference number, payee or description search. */
  q: z.string().trim().max(100).optional(),
  sort: sortQuery(
    ['createdAt', 'expenseDate', 'amount', 'submittedAt', 'approvedAt', 'referenceNo'] as const,
    'createdAt:desc',
  ),
};

export const listMineQuery = z.object(listFilters);
export const listAllQuery = z.object({ ...listFilters, submittedById: z.string().uuid().optional() });

const userRef = z.object({ id: z.string().uuid(), fullName: z.string() });

export const stepSchema = z.object({
  id: z.string().uuid(),
  cycle: z.number().int(),
  levelNo: z.number().int(),
  label: z.string(),
  approverType: z.enum(['ROLE', 'USER']),
  roleId: z.string().uuid().nullable(),
  userId: z.string().uuid().nullable(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'SKIPPED']),
  actedBy: userRef.nullable(),
  actedAt: z.string().datetime().nullable(),
  comment: z.string().nullable(),
});

const accountRef = z.object({
  id: z.string().uuid(),
  type: z.enum(['USER', 'COMPANY']),
  name: z.string(),
  bankName: z.string(),
  accountNumber: z.string(),
  currency: z.string(),
});

export const expenseSummarySchema = z.object({
  id: z.string().uuid(),
  requestType,
  paymentSource,
  /** TRANSFER: the receiving account. */
  bankAccount: accountRef.nullable(),
  /** TRANSFER: the sending account. */
  fromAccount: accountRef.nullable(),
  /** TRANSFER: what the receiving account gets, in its currency. */
  toAmount: z.string().nullable(),
  adjustmentDirection: adjustmentDirection.nullable(),
  scope: expenseScope,
  project: z.object({ id: z.string().uuid(), code: z.string(), name: z.string() }).nullable(),
  category: z.object({
    id: z.string().uuid(),
    code: z.string(),
    name: z.string(),
    parentName: z.string().nullable(),
  }),
  expenseDate: z.string(),
  amount: z.string(),
  currency: z.string(),
  /** LKR per 1 USD (null for LKR requests). */
  exchangeRate: z.string().nullable(),
  /** The amount in LKR (approval bands and reports use this). */
  amountLkr: z.string(),
  description: z.string(),
  payeeName: z.string(),
  status: expenseStatus,
  submittedBy: userRef,
  submittedAt: z.string().datetime().nullable(),
  referenceNo: z.string().nullable(),
  approvedAt: z.string().datetime().nullable(),
  paidAt: z.string().datetime().nullable(),
  currentLevel: z.number().int().nullable(),
  currentStepLabel: z.string().nullable(),
  version: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const paymentSchema = z.object({
  id: z.string().uuid(),
  paidAt: z.string().datetime(),
  bankName: z.string(),
  accountRef: z.string().nullable(),
  slipOrTxnNo: z.string(),
  /** What left the account, in the account's currency. */
  amount: z.string(),
  currency: z.string(),
  exchangeRate: z.string().nullable(),
  amountLkr: z.string(),
  slipFileId: z.string().uuid().nullable(),
  bankAccount: accountRef.nullable(),
  recordedBy: userRef,
  createdAt: z.string().datetime(),
});

export const timelineEntrySchema = z.object({
  id: z.string().uuid(),
  action: z.string(),
  actor: userRef.nullable(),
  comment: z.string().nullable(),
  details: z.unknown(),
  createdAt: z.string().datetime(),
});

export const expenseDetailSchema = expenseSummarySchema.extend({
  payeeDetails: z.string().nullable(),
  cancelledAt: z.string().datetime().nullable(),
  cancelReason: z.string().nullable(),
  currentCycle: z.number().int(),
  attachments: z.array(fileSchema),
  steps: z.array(stepSchema),
  payment: paymentSchema.nullable(),
  timeline: z.array(timelineEntrySchema),
  /** What the caller may do now (UX hints; the server re-checks every action). */
  can: z.object({
    edit: z.boolean(),
    submit: z.boolean(),
    discard: z.boolean(),
    approve: z.boolean(),
    cancel: z.boolean(),
    pay: z.boolean(),
  }),
});
