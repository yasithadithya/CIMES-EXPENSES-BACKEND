import { z } from 'zod';
import { prisma } from '../db';
import { createModuleRouter } from '../http';
import { generateOpenApiDocument } from '../openapi';

const m = createModuleRouter('', 'System');

m.route({
  method: 'get',
  path: '/health',
  summary: 'Health check (includes database)',
  access: 'public',
  response: z.object({ status: z.enum(['ok', 'degraded']), db: z.enum(['ok', 'error']), time: z.string() }),
  handler: async ({ res }) => {
    let db: 'ok' | 'error' = 'ok';
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      db = 'error';
    }
    res.status(db === 'ok' ? 200 : 503);
    res.json({ data: { status: db === 'ok' ? 'ok' : 'degraded', db, time: new Date().toISOString() } });
  },
});

m.route({
  method: 'get',
  path: '/health/live',
  summary: 'Liveness check (no database). Safe for uptime pingers and platform health checks.',
  access: 'public',
  response: z.object({ status: z.literal('ok'), time: z.string() }),
  handler: async ({ res }) => {
    res.json({ data: { status: 'ok' as const, time: new Date().toISOString() } });
  },
});

m.route({
  method: 'get',
  path: '/openapi.json',
  summary: 'OpenAPI document',
  access: 'public',
  handler: async ({ res }) => {
    res.json(generateOpenApiDocument());
  },
});

export const systemRoutes = m;
