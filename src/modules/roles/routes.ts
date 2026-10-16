import { z } from 'zod';
import { groupedPermissions } from '../../core/permissions';
import { createModuleRouter, created, idParams, ok, paginated } from '../../core/http';
import { actorFrom } from '../audit';
import {
  createRoleBody,
  listRolesQuery,
  permissionGroupSchema,
  roleSchema,
  setActiveBody,
  setPermissionsBody,
  updateRoleBody,
} from './schemas';
import * as roles from './service';

const m = createModuleRouter('/roles', 'Roles');

m.route({
  method: 'get',
  path: '/',
  summary: 'List roles',
  access: { any: ['admin.roles.view', 'admin.roles.manage', 'admin.users.manage'] },
  query: listRolesQuery,
  response: roleSchema,
  paginated: true,
  handler: async ({ res, query }) => {
    const { rows, total } = await roles.list(query);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

m.route({
  method: 'get',
  path: '/:id',
  summary: 'Get a role',
  access: { any: ['admin.roles.view', 'admin.roles.manage'] },
  params: idParams,
  response: roleSchema,
  handler: async ({ res, params }) => ok(res, await roles.get(params.id)),
});

m.route({
  method: 'post',
  path: '/',
  summary: 'Create a role',
  access: { all: ['admin.roles.manage'] },
  body: createRoleBody,
  response: roleSchema,
  handler: async ({ res, body, auth }) => created(res, await roles.create(body, actorFrom(auth))),
});

m.route({
  method: 'patch',
  path: '/:id',
  summary: 'Update role name/description (system roles cannot be renamed)',
  access: { all: ['admin.roles.manage'] },
  params: idParams,
  body: updateRoleBody,
  response: roleSchema,
  handler: async ({ res, params, body, auth }) => ok(res, await roles.update(params.id, body, actorFrom(auth))),
});

m.route({
  method: 'put',
  path: '/:id/permissions',
  summary: "Replace a role's permissions",
  access: { all: ['admin.roles.manage'] },
  params: idParams,
  body: setPermissionsBody,
  response: roleSchema,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await roles.setPermissions(params.id, body.permissionKeys, { ...actorFrom(auth), actorId: auth.user.id })),
});

m.route({
  method: 'post',
  path: '/:id/active',
  summary: 'Activate or deactivate a role (system roles cannot be deactivated)',
  access: { all: ['admin.roles.manage'] },
  params: idParams,
  body: setActiveBody,
  response: roleSchema,
  status: 200,
  handler: async ({ res, params, body, auth }) =>
    ok(res, await roles.setActive(params.id, body.isActive, { ...actorFrom(auth), actorId: auth.user.id })),
});

export const rolesRoutes = m;

const p = createModuleRouter('/permissions', 'Roles');

p.route({
  method: 'get',
  path: '/',
  summary: 'Grouped permission registry (for the role editor checklist)',
  access: { any: ['admin.roles.view', 'admin.roles.manage'] },
  response: z.array(permissionGroupSchema),
  handler: async ({ res }) => ok(res, groupedPermissions()),
});

export const permissionsRoutes = p;
