import type { RequestHandler } from 'express';

/**
 * Middleware markers used by `scripts/check-routes.ts` to verify that every route
 * has authenticate + permission + validation middleware.
 */
export const MW_KIND = Symbol.for('cimes.middlewareKind');
export type MiddlewareKind = 'authenticate' | 'permission' | 'validate' | 'public';

export function mark<T extends RequestHandler>(fn: T, kind: MiddlewareKind): T {
  Object.defineProperty(fn, MW_KIND, { value: kind, enumerable: false });
  return fn;
}

export function kindOf(fn: unknown): MiddlewareKind | undefined {
  if (typeof fn !== 'function') return undefined;
  return (fn as unknown as Record<symbol, MiddlewareKind | undefined>)[MW_KIND];
}
