import { z } from 'zod';
import { createModuleRouter, created, idParams, moneyInputAllowZero, ok } from '../../../core/http';
import { actorFrom } from '../../audit';
import { expenseSummarySchema } from '../expenses/schemas';
import { pendingForApprover } from '../expenses/service';
import * as matrix from './matrix.service';

// ── Approvals inbox ──
const a = createModuleRouter('/approvals', 'Approvals');

a.route({
  method: 'get',
  path: '/pending',
  summary: 'Expenses where the caller is an eligible approver at the current level',
  access: { all: ['expense.approve'] },
  response: expenseSummarySchema,
  paginated: true,
  handler: async ({ res, auth }) => {
    const rows = await pendingForApprover(auth);
    res.json({ data: rows, meta: { page: 1, pageSize: rows.length, total: rows.length } });
  },
});

export const approvalsRoutes = a;

// ── Approval matrix ──
const m = createModuleRouter('/approval-rules', 'Approval matrix');

const levelInput = z.object({
  levelNo: z.number().int().min(1).max(10),
  approverType: z.enum(['ROLE', 'USER']),
  roleId: z.string().uuid().nullable().optional(),
  userId: z.string().uuid().nullable().optional(),
  label: z.string().trim().min(1).max(60),
});

const ruleBody = z.object({
  name: z.string().trim().min(2).max(100),
  requestType: z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME', 'ANY']).default('ANY'),
  scope: z.enum(['PROJECT', 'GENERAL', 'ANY']).default('ANY'),
  categoryId: z.string().uuid().nullable().default(null),
  minAmount: moneyInputAllowZero.default('0'),
  maxAmount: moneyInputAllowZero.nullable().default(null),
  priority: z.number().int().min(0).max(1000).default(0),
  isActive: z.boolean().default(true),
  levels: z.array(levelInput).min(1, 'Add at least one level').max(10),
});

const ruleSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  requestType: z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME', 'ANY']),
  scope: z.enum(['PROJECT', 'GENERAL', 'ANY']),
  categoryId: z.string().uuid().nullable(),
  category: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable(),
  minAmount: z.string(),
  maxAmount: z.string().nullable(),
  priority: z.number().int(),
  isActive: z.boolean(),
  levels: z.array(
    z.object({
      id: z.string().uuid(),
      levelNo: z.number().int(),
      approverType: z.enum(['ROLE', 'USER']),
      roleId: z.string().uuid().nullable(),
      userId: z.string().uuid().nullable(),
      label: z.string(),
      role: z.object({ id: z.string(), name: z.string(), isActive: z.boolean() }).nullable(),
      user: z.object({ id: z.string(), fullName: z.string(), isActive: z.boolean() }).nullable(),
    }),
  ),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

m.route({
  method: 'get',
  path: '/',
  summary: 'List approval rules with levels',
  access: { all: ['expense.approvalMatrix.manage'] },
  response: z.array(ruleSchema),
  handler: async ({ res }) => ok(res, await matrix.list()),
});

m.route({
  method: 'get',
  path: '/:id',
  summary: 'Get an approval rule',
  access: { all: ['expense.approvalMatrix.manage'] },
  params: idParams,
  response: ruleSchema,
  handler: async ({ res, params }) => ok(res, await matrix.get(params.id)),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create an approval rule (bands must not overlap; levels contiguous from 1)',
  access: { all: ['expense.approvalMatrix.manage'] },
  body: ruleBody,
  response: ruleSchema,
  handler: async ({ res, body, auth }) => created(res, await matrix.create(body, actorFrom(auth))),
});

m.route({
  method: 'put',
  path: '/:id',
  summary: 'Replace an approval rule and its levels (in-flight expenses keep their snapshot)',
  access: { all: ['expense.approvalMatrix.manage'] },
  params: idParams,
  body: ruleBody,
  response: ruleSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await matrix.update(params.id, body, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/:id/active',
  summary: 'Activate or deactivate a rule',
  access: { all: ['expense.approvalMatrix.manage'] },
  params: idParams,
  body: z.object({ isActive: z.boolean() }),
  response: ruleSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await matrix.setActive(params.id, body.isActive, actorFrom(auth))),
});

export const approvalRulesRoutes = m;
