import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { createModuleRouter, idParams, ok, paginated, paginationQuery, queryBoolean } from '../../core/http';
import * as n from './service';

const testLimiter = rateLimit({
  windowMs: 60_000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: 'Too many test notifications. Please wait a minute.' } });
  },
});

const m = createModuleRouter('/notifications', 'Notifications');

const notificationSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  readAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

m.route({
  method: 'get',
  path: '/',
  summary: "List the caller's notifications",
  access: 'authenticated',
  query: z.object({ ...paginationQuery, unreadOnly: queryBoolean.optional() }),
  response: notificationSchema,
  paginated: true,
  handler: async ({ res, query, auth }) => {
    const { rows, total } = await n.list(auth.user.id, query);
    paginated(res, rows, { page: query.page, pageSize: query.pageSize, total });
  },
});

m.route({
  method: 'get',
  path: '/unread-count',
  summary: 'Unread notification count',
  access: 'authenticated',
  response: z.object({ count: z.number().int() }),
  handler: async ({ res, auth }) => ok(res, { count: await n.unreadCount(auth.user.id) }),
});

m.route({
  method: 'post',
  path: '/:id/read',
  summary: 'Mark one notification read',
  access: 'authenticated',
  params: idParams,
  response: z.object({ success: z.literal(true) }),
  status: 200,
  handler: async ({ res, params, auth }) => {
    await n.markRead(auth.user.id, params.id);
    ok(res, { success: true as const });
  },
});

m.route({
  method: 'post',
  path: '/read-all',
  summary: 'Mark all notifications read',
  access: 'authenticated',
  response: z.object({ updated: z.number().int() }),
  status: 200,
  handler: async ({ res, auth }) => ok(res, { updated: await n.markAllRead(auth.user.id) }),
});

export const notificationsRoutes = m;

const p = createModuleRouter('/push', 'Notifications');

p.route({
  method: 'get',
  path: '/public-key',
  summary: 'VAPID public key for web push subscriptions',
  access: 'authenticated',
  response: z.object({ publicKey: z.string().nullable() }),
  handler: async ({ res }) => ok(res, { publicKey: n.vapidPublicKey }),
});

p.route({
  method: 'post',
  path: '/subscribe',
  summary: 'Register this browser for web push',
  access: 'authenticated',
  body: z.object({
    endpoint: z.string().url().max(1000),
    keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
  }),
  response: z.object({ success: z.literal(true) }),
  status: 200,
  handler: async ({ req, res, body, auth }) => {
    await n.subscribe(auth.user.id, { endpoint: body.endpoint, p256dh: body.keys.p256dh, auth: body.keys.auth, userAgent: req.get('user-agent')?.slice(0, 300) });
    ok(res, { success: true as const });
  },
});

p.route({
  method: 'post',
  path: '/unsubscribe',
  summary: 'Remove this browser from web push',
  access: 'authenticated',
  body: z.object({ endpoint: z.string().url().max(1000) }),
  response: z.object({ success: z.literal(true) }),
  status: 200,
  handler: async ({ res, body, auth }) => {
    await n.unsubscribe(auth.user.id, body.endpoint);
    ok(res, { success: true as const });
  },
});

p.route({
  method: 'get',
  path: '/status',
  summary: "Web push diagnostics for the caller's devices",
  access: 'authenticated',
  response: z.object({ serverEnabled: z.boolean(), publicKey: z.string().nullable(), subscriptions: z.number().int() }),
  handler: async ({ res, auth }) => ok(res, await n.pushStatus(auth.user.id)),
});

p.route({
  method: 'post',
  path: '/test',
  summary: "Send a test push to the caller's own devices",
  access: 'authenticated',
  before: [testLimiter],
  body: z.object({ endpoint: z.string().url().max(1000).optional() }),
  response: z.object({
    serverEnabled: z.boolean(),
    sent: z.number().int(),
    failed: z.array(z.object({ statusCode: z.number().int().nullable(), message: z.string() })),
    thisDeviceRegistered: z.boolean(),
  }),
  status: 200,
  handler: async ({ res, body, auth }) => ok(res, await n.sendTestPush(auth.user.id, body.endpoint)),
});

export const pushRoutes = p;
