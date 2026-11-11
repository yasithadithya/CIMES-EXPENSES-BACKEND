import { z } from 'zod';
import { createModuleRouter, created, idParams, ok, queryBoolean } from '../../../core/http';
import { actorFrom } from '../../audit';
import { EXPENSE_READ_ACCESS } from '../shared';
import * as categories from './service';

const m = createModuleRouter('/categories', 'Categories');

const appliesTo = z.enum(['PROJECT', 'GENERAL', 'BOTH']);
/**
 * EXPENSE categories are offered on expenses, ADJUSTMENT on adjustments, INCOME on project income;
 * a TOP_UP / TRANSFER category is used automatically for top-ups / transfers.
 */
const kind = z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME', 'ASSET_PURCHASE']);
const code = z
  .string()
  .trim()
  .toUpperCase()
  .min(2)
  .max(20)
  .regex(/^[A-Z0-9-]+$/, 'Code may contain letters, numbers and dashes');

export const categorySchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  name: z.string(),
  parentId: z.string().uuid().nullable(),
  appliesTo,
  kind,
  isActive: z.boolean(),
  sortOrder: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

m.route({
  method: 'get',
  path: '/',
  summary: 'Category tree (top level with children)',
  access: { any: EXPENSE_READ_ACCESS },
  query: z.object({ isActive: queryBoolean.optional() }),
  response: z.array(categorySchema.extend({ children: z.array(categorySchema) })),
  handler: async ({ res, query }) => ok(res, await categories.tree(query.isActive)),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a category',
  access: { all: ['expense.master.manage'] },
  body: z.object({
    code,
    name: z.string().trim().min(2).max(100),
    parentId: z.string().uuid().nullable().optional(),
    appliesTo,
    kind: kind.default('EXPENSE'),
    sortOrder: z.number().int().min(0).max(9999).default(0),
  }),
  response: categorySchema,
  handler: async ({ res, body, auth }) => created(res, await categories.create(body, actorFrom(auth))),
});

m.route({
  method: 'patch',
  path: '/:id',
  summary: 'Update a category',
  access: { all: ['expense.master.manage'] },
  params: idParams,
  body: z
    .object({
      code: code.optional(),
      name: z.string().trim().min(2).max(100).optional(),
      parentId: z.string().uuid().nullable().optional(),
      appliesTo: appliesTo.optional(),
      kind: kind.optional(),
      sortOrder: z.number().int().min(0).max(9999).optional(),
    })
    .refine((v) => Object.keys(v).length > 0, 'Nothing to update'),
  response: categorySchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await categories.update(params.id, body, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/:id/active',
  summary: 'Activate or deactivate a category',
  access: { all: ['expense.master.manage'] },
  params: idParams,
  body: z.object({ isActive: z.boolean() }),
  response: categorySchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await categories.setActive(params.id, body.isActive, actorFrom(auth))),
});

export const categoriesRoutes = m;
