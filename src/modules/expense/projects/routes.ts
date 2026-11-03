import { z } from 'zod';
import {
  createModuleRouter,
  created,
  idParams,
  ok,
  paginated,
  paginationQuery,
  queryBoolean,
} from '../../../core/http';
import { actorFrom } from '../../audit';
import { EXPENSE_READ_ACCESS } from '../shared';
import * as projects from './service';

const m = createModuleRouter('/projects', 'Projects');

const code = z
  .string()
  .trim()
  .toUpperCase()
  .min(2)
  .max(20)
  .regex(/^[A-Z0-9-]+$/, 'Code may contain letters, numbers and dashes');

export const projectSchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  name: z.string(),
  client: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

m.route({
  method: 'get',
  path: '/',
  summary: 'List projects',
  access: { any: EXPENSE_READ_ACCESS },
  query: z.object({
    ...paginationQuery,
    pageSize: z.coerce.number().int().min(1).max(100).default(100),
    search: z.string().trim().max(100).optional(),
    isActive: queryBoolean.optional(),
  }),
  response: projectSchema,
  paginated: true,
  handler: async ({ res, query }) => {
    const { rows, total } = await projects.list(query);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a project',
  access: { all: ['expense.master.manage'] },
  body: z.object({
    code,
    name: z.string().trim().min(2).max(150),
    client: z.string().trim().max(150).optional(),
  }),
  response: projectSchema,
  handler: async ({ res, body, auth }) => created(res, await projects.create(body, actorFrom(auth))),
});

m.route({
  method: 'patch',
  path: '/:id',
  summary: 'Update a project',
  access: { all: ['expense.master.manage'] },
  params: idParams,
  body: z
    .object({
      code: code.optional(),
      name: z.string().trim().min(2).max(150).optional(),
      client: z.string().trim().max(150).nullable().optional(),
    })
    .refine((v) => Object.keys(v).length > 0, 'Nothing to update'),
  response: projectSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await projects.update(params.id, body, actorFrom(auth))),
});

m.route({
  method: 'post',
  path: '/:id/active',
  summary: 'Activate or deactivate a project (history keeps showing it)',
  access: { all: ['expense.master.manage'] },
  params: idParams,
  body: z.object({ isActive: z.boolean() }),
  response: projectSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await projects.setActive(params.id, body.isActive, actorFrom(auth))),
});

export const projectsRoutes = m;
