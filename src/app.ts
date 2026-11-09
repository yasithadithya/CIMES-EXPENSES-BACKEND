import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env';
import { errorHandler, notFoundHandler, type ModuleRouter } from './core/http';
import { logger } from './core/logger';
import { trackActivity } from './core/system/keep-alive';
import { systemRoutes } from './core/system/routes';
import { auditRoutes } from './modules/audit';
import { authRoutes } from './modules/auth';
import {
  accountsRoutes,
  approvalRulesRoutes,
  approvalsRoutes,
  categoriesRoutes,
  dashboardRoutes,
  expensesRoutes,
  projectsRoutes,
  referenceFormatsRoutes,
  reportsRoutes,
} from './modules/expense';
import { filesRoutes } from './modules/files';
import { notificationsRoutes, pushRoutes } from './modules/notifications';
import { permissionsRoutes, rolesRoutes } from './modules/roles';
import { settingsRoutes } from './modules/settings';
import { usersRoutes } from './modules/users';

/** All module routers, in mount order. New modules (e.g. CIMES Planner) register here. */
export const moduleRouters: ModuleRouter[] = [
  systemRoutes,
  authRoutes,
  usersRoutes,
  rolesRoutes,
  permissionsRoutes,
  auditRoutes,
  settingsRoutes,
  filesRoutes,
  projectsRoutes,
  categoriesRoutes,
  accountsRoutes,
  expensesRoutes,
  approvalsRoutes,
  approvalRulesRoutes,
  referenceFormatsRoutes,
  notificationsRoutes,
  pushRoutes,
  reportsRoutes,
  dashboardRoutes,
];

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(trackActivity);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && incoming.length <= 100 ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      autoLogging: { ignore: (req) => req.url === '/api/v1/health' || req.url === '/api/v1/health/live' },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      serializers: {
        req: (req: { id: unknown; method: unknown; url: unknown }) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res: { statusCode: unknown }) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: env.WEB_ORIGIN, credentials: true }));
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  for (const m of moduleRouters) {
    app.use(`/api/v1${m.basePath}`, m.router);
  }

  // Render probes GET/HEAD / on deploy; answer 200 instead of logging a 404 warning.
  app.get('/', (_req, res) => {
    res.json({ data: { name: 'CIMES API', status: 'ok' } });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
