import { z } from 'zod';
import { createModuleRouter, created, idParams, ok, paginated } from '../../core/http';
import { actorFrom } from '../audit';
import {
  createUserBody,
  listUsersQuery,
  resetPasswordBody,
  setActiveBody,
  setRolesBody,
  updateUserBody,
  userOptionSchema,
  userSchema,
} from './schemas';
import * as users from './service';

const m = createModuleRouter('/users', 'Users');

m.route({
  method: 'get',
  path: '/',
  summary: 'List users',
  access: { all: ['admin.users.view'] },
  query: listUsersQuery,
  response: userSchema,
  paginated: true,
  handler: async ({ res, query }) => {
    const { rows, total } = await users.list(query);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

m.route({
  method: 'get',
  path: '/options',
  summary: 'Active users for pickers (id + name only)',
  access: { any: ['admin.users.view', 'expense.approvalMatrix.manage', 'expense.reports.view', 'expense.view.all', 'account.manage'] },
  query: z.object({ search: z.string().trim().max(100).optional() }),
  response: z.array(userOptionSchema),
  handler: async ({ res, query }) => ok(res, await users.options(query.search)),
});

m.route({
  method: 'get',
  path: '/:id',
  summary: 'Get a user',
  access: { all: ['admin.users.view'] },
  params: idParams,
  response: userSchema,
  handler: async ({ res, params }) => ok(res, await users.get(params.id)),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a user (temporary password or emailed set-password link)',
  access: { all: ['admin.users.manage'] },
  body: createUserBody,
  response: userSchema,
  handler: async ({ res, body, auth }) => created(res, await users.create(body, { ...actorFrom(auth), actorId: auth.user.id })),
});

m.route({
  method: 'patch',
  path: '/:id',
  summary: 'Update user profile fields',
  access: { all: ['admin.users.manage'] },
  params: idParams,
  body: updateUserBody,
  response: userSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await users.update(params.id, body, { ...actorFrom(auth), actorId: auth.user.id })),
});

m.route({
  method: 'post',
  path: '/:id/active',
  summary: 'Activate or deactivate a user',
  access: { all: ['admin.users.manage'] },
  params: idParams,
  body: setActiveBody,
  response: userSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await users.setActive(params.id, body.isActive, { ...actorFrom(auth), actorId: auth.user.id })),
});

m.route({
  method: 'put',
  path: '/:id/roles',
  summary: "Replace a user's roles",
  access: { all: ['admin.users.manage'] },
  params: idParams,
  body: setRolesBody,
  response: userSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await users.setRoles(params.id, body.roleIds, { ...actorFrom(auth), actorId: auth.user.id })),
});

m.route({
  method: 'post',
  path: '/:id/reset-password',
  summary: 'Admin password reset (revokes all sessions)',
  access: { all: ['admin.users.manage'] },
  params: idParams,
  body: resetPasswordBody,
  response: userSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await users.adminResetPassword(params.id, body, { ...actorFrom(auth), actorId: auth.user.id })),
});

export const usersRoutes = m;
