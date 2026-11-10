import { z } from 'zod';
import { createModuleRouter, created, idParams, ok } from '../../../core/http';
import { actorFrom } from '../../audit';
import * as refs from './service';

const m = createModuleRouter('/reference-formats', 'Reference formats');

const formatBody = z.object({
  name: z.string().trim().min(2).max(100),
  template: z.string().trim().min(3).max(100),
  requestType: z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME']).nullable().default(null),
  scope: z.enum(['PROJECT', 'GENERAL']).nullable().default(null),
  categoryId: z.string().uuid().nullable().default(null),
  priority: z.number().int().min(0).max(1000).default(0),
  isActive: z.boolean().default(true),
});

const formatSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  template: z.string(),
  requestType: z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME']).nullable(),
  scope: z.enum(['PROJECT', 'GENERAL']).nullable(),
  categoryId: z.string().uuid().nullable(),
  category: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable(),
  priority: z.number().int(),
  isActive: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

m.route({
  method: 'get',
  path: '/',
  summary: 'List reference number formats',
  access: { all: ['expense.referenceFormat.manage'] },
  response: z.array(formatSchema),
  handler: async ({ res }) => ok(res, await refs.list()),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a reference number format',
  access: { all: ['expense.referenceFormat.manage'] },
  body: formatBody,
  response: formatSchema,
  handler: async ({ res, body, auth }) => created(res, await refs.create(body, actorFrom(auth))),
});

m.route({
  method: 'put',
  path: '/:id',
  summary: 'Update a reference number format (does not change numbers already issued)',
  access: { all: ['expense.referenceFormat.manage'] },
  params: idParams,
  body: formatBody,
  response: formatSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await refs.update(params.id, body, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/preview',
  summary: 'Live preview of a template (validation + example number)',
  access: { all: ['expense.referenceFormat.manage'] },
  body: z.object({
    template: z.string().max(100),
    requestType: z.enum(['EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'TRANSFER', 'INCOME']).default('EXPENSE'),
    scope: z.enum(['PROJECT', 'GENERAL']).default('GENERAL'),
    categoryId: z.string().uuid().optional(),
    projectId: z.string().uuid().optional(),
  }),
  response: z.object({
    valid: z.boolean(),
    errors: z.array(z.string()),
    example: z.string().nullable(),
    nextValue: z.number().int().nullable(),
  }),
  status: 200,
  handler: async ({ res, body }) => ok(res, await refs.preview(body)),
});

export const referenceFormatsRoutes = m;
