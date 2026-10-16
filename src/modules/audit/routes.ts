import { z } from 'zod';
import { createModuleRouter, paginated, paginationQuery } from '../../core/http';
import * as audit from './service';

const m = createModuleRouter('/audit', 'Audit');

const auditRow = z.object({
  id: z.string().uuid(),
  actorId: z.string().uuid().nullable(),
  actor: z.object({ id: z.string(), username: z.string(), fullName: z.string() }).nullable(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string().nullable(),
  before: z.unknown(),
  after: z.unknown(),
  comment: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: z.string().datetime(),
});

m.route({
  method: 'get',
  path: '/',
  summary: 'List audit log entries',
  access: { all: ['admin.audit.view'] },
  query: z.object({
    ...paginationQuery,
    entityType: z.string().max(64).optional(),
    entityId: z.string().max(64).optional(),
    actorId: z.string().uuid().optional(),
    action: z.string().max(64).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  }),
  response: auditRow,
  paginated: true,
  handler: async ({ res, query }) => {
    const { rows, total } = await audit.list(query);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

export const auditRoutes = m;
