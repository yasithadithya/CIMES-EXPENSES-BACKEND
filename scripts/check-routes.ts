/**
 * Route audit: every route must have authenticate → permission → validate (in that order),
 * except the public allow-list, which must still validate input (raw file endpoints excepted).
 * Exits non-zero if any route violates the rule.  Run: npm run check:routes
 */
import type { Express } from 'express';
import { kindOf, type MiddlewareKind } from '../src/core/http/markers';

process.env.NODE_ENV ??= 'development';

const PUBLIC_ALLOWLIST = new Set([
  'GET /api/v1/health',
  'GET /api/v1/openapi.json',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/logout',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  // Development-only local storage (HMAC token in the URL; disabled when R2 is configured)
  'PUT /api/v1/files/local/:token',
  'GET /api/v1/files/local/:token',
]);
const NO_VALIDATE_OK = new Set(['PUT /api/v1/files/local/:token', 'GET /api/v1/files/local/:token']);

interface Layer {
  name?: string;
  handle: { stack?: Layer[] } & ((...args: unknown[]) => unknown);
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: unknown }[] };
  regexp?: RegExp;
}

function basePathOf(layer: Layer, mounts: Map<unknown, string>): string {
  return mounts.get(layer.handle) ?? '';
}

async function main(): Promise<void> {
  const { createApp, moduleRouters } = await import('../src/app');
  const app = createApp() as Express & { _router: { stack: Layer[] } };
  const mounts = new Map<unknown, string>(moduleRouters.map((m) => [m.router, `/api/v1${m.basePath}`]));

  const problems: string[] = [];
  let count = 0;
  for (const layer of app._router.stack) {
    const sub = layer.handle.stack;
    if (!sub || layer.name !== 'router') continue;
    const base = basePathOf(layer, mounts);
    for (const l of sub) {
      if (!l.route) continue;
      for (const method of Object.keys(l.route.methods)) {
        count++;
        const id = `${method.toUpperCase()} ${base}${l.route.path === '/' ? '' : l.route.path}`;
        const kinds = l.route.stack.map((s: { handle: unknown }) => kindOf(s.handle)).filter((k: MiddlewareKind | undefined): k is MiddlewareKind => !!k);
        if (kinds.includes('public')) {
          if (!PUBLIC_ALLOWLIST.has(id)) problems.push(`${id}: public route not in the allow-list`);
          if (!kinds.includes('validate') && !NO_VALIDATE_OK.has(id)) problems.push(`${id}: missing validation`);
          continue;
        }
        const ia = kinds.indexOf('authenticate');
        const ip = kinds.indexOf('permission');
        const iv = kinds.indexOf('validate');
        if (ia < 0) problems.push(`${id}: missing authenticate`);
        if (ip < 0) problems.push(`${id}: missing permission check`);
        if (iv < 0) problems.push(`${id}: missing validation`);
        if (ia >= 0 && ip >= 0 && iv >= 0 && !(ia < ip && ip < iv)) problems.push(`${id}: middleware out of order (${kinds.join(' → ')})`);
      }
    }
  }

  if (problems.length > 0) {
    console.error(`✗ ${problems.length} route problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`✓ ${count} routes checked: all have authenticate + permission + validation (or are allow-listed public routes)`);
  process.exit(0);
}

void main();
