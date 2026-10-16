import { createModuleRouter, ok } from '../../core/http';
import { actorFrom } from '../audit';
import { companySettingsSchema, getCompany, updateCompany } from './service';

const m = createModuleRouter('/settings', 'Settings');

m.route({
  method: 'get',
  path: '/company',
  summary: 'Get company settings',
  access: 'authenticated',
  response: companySettingsSchema,
  handler: async ({ res }) => ok(res, await getCompany()),
});

m.route({
  method: 'put',
  path: '/company',
  summary: 'Update company settings',
  access: { all: ['admin.settings.manage'] },
  body: companySettingsSchema,
  response: companySettingsSchema,
  status: 200,
  handler: async ({ res, body, auth }) => ok(res, await updateCompany(body, actorFrom(auth))),
});

export const settingsRoutes = m;
