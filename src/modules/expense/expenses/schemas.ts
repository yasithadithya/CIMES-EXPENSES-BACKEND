import { z } from 'zod';
import { dateOnly, moneyInput, paginationQuery, sortQuery } from '../../../core/http';
import { fileSchema } from '../../files';

export const expenseStatus = z.enum(['DRAFT', 'PENDING_APPROVAL', 'RETURNED', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED']);
export const requestType = z.enum(['ADVANCE', 'REIMBURSEMENT']);
export const expenseScope = z.enum(['PROJECT', 'GENERAL']);

export const expenseInput = z.object({
  requestType,
  scope: expenseScope,
  projectId: z.string().uuid().nullable().optional(),
  categoryId: z.string().uuid(),
  expenseDate: dateOnly,
  amount: moneyInput,
  description: z.string().trim().min(3, 'Describe the expense').max(2000),
  payeeName: z.string().trim().min(2, 'Enter the payee').max(200),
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
  scope: expenseScope.optional(),
  projectId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  minAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  maxAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  /** Reference number, payee or description search. */
  q: z.string().trim().max(100).optional(),
  sort: sortQuery(['createdAt', 'expenseDate', 'amount', 'submittedAt', 'approvedAt', 'referenceNo'] as const, 'createdAt:desc'),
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

export const expenseSummarySchema = z.object({
  id: z.string().uuid(),
  requestType,
  scope: expenseScope,
  project: z.object({ id: z.string().uuid(), code: z.string(), name: z.string() }).nullable(),
  category: z.object({ id: z.string().uuid(), code: z.string(), name: z.string(), parentName: z.string().nullable() }),
  expenseDate: z.string(),
  amount: z.string(),
  currency: z.string(),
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
  amount: z.string(),
  slipFileId: z.string().uuid().nullable(),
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
