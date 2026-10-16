import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z, type ZodTypeAny } from 'zod';
import type { AuthContext } from '../auth/context';
import { authenticate, requireAnyPermission, requirePermission } from '../auth/middleware';
import { errorEnvelope, openApiRegistry, pageMeta } from '../openapi';
import type { PermissionKey } from '../permissions/registry';
import { asyncHandler } from './asyncHandler';
import { UnauthenticatedError } from './errors';
import { mark } from './markers';
import { validate } from './validate';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Out<T> = T extends ZodTypeAny ? z.output<T> : Record<string, never>;

/**
 * Access rule for a route:
 * - `'public'`: no authentication (auth allow-list only)
 * - `'authenticated'`: any signed-in user (object-level checks in the service)
 * - `{ all: [...] }` / `{ any: [...] }`: permission keys
 */
export type Access = 'public' | 'authenticated' | { all: PermissionKey[] } | { any: PermissionKey[] };

export interface RouteContext<B, Q, P> {
  req: Request;
  res: Response;
  body: B;
  query: Q;
  params: P;
  /** Authenticated caller. Throws on public routes. */
  auth: AuthContext;
}

export interface RouteSpec<B extends ZodTypeAny | undefined, Q extends ZodTypeAny | undefined, P extends ZodTypeAny | undefined> {
  method: Method;
  path: string;
  summary: string;
  access: Access;
  body?: B;
  query?: Q;
  params?: P;
  /** Zod schema of `data` in the success envelope (documentation + generated frontend types). */
  response?: ZodTypeAny;
  /** Response is paginated (`meta` present). */
  paginated?: boolean;
  /** Response is a file/CSV, not JSON. */
  produces?: 'text/csv';
  status?: 200 | 201 | 204;
  /** Runs before authentication (e.g. rate limiters). */
  before?: RequestHandler[];
  handler: (ctx: RouteContext<Out<B>, Out<Q>, Out<P>>) => Promise<void>;
}

const publicMarker: RequestHandler = mark((_req, _res, next) => next(), 'public');

function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/**
 * Module router. Every route is mounted as: authenticate → permission → validate → handler,
 * and registered in the OpenAPI document from the same Zod schemas.
 */
export function createModuleRouter(basePath: string, tag: string) {
  const router = Router();

  function route<B extends ZodTypeAny | undefined = undefined, Q extends ZodTypeAny | undefined = undefined, P extends ZodTypeAny | undefined = undefined>(
    spec: RouteSpec<B, Q, P>,
  ): void {
    const chain: RequestHandler[] = [...(spec.before ?? [])];
    if (spec.access === 'public') {
      chain.push(publicMarker);
    } else {
      chain.push(authenticate);
      if (spec.access === 'authenticated') chain.push(requirePermission());
      else if ('all' in spec.access) chain.push(requirePermission(...spec.access.all));
      else chain.push(requireAnyPermission(...spec.access.any));
    }
    chain.push(validate({ body: spec.body, query: spec.query, params: spec.params }));
    chain.push(
      asyncHandler(async (req, res) => {
        const ctx = {
          req,
          res,
          body: req.body as Out<B>,
          query: req.query as unknown as Out<Q>,
          params: req.params as unknown as Out<P>,
          get auth(): AuthContext {
            if (!req.auth) throw new UnauthenticatedError();
            return req.auth;
          },
        };
        await spec.handler(ctx);
      }),
    );
    router[spec.method](spec.path, ...chain);

    // OpenAPI registration
    const fullPath = toOpenApiPath(`/api/v1${basePath}${spec.path === '/' ? '' : spec.path}`);
    const status = spec.status ?? (spec.method === 'post' ? 201 : 200);
    const dataSchema = spec.response ?? z.unknown();
    const successSchema = spec.paginated
      ? z.object({ data: z.array(dataSchema), meta: pageMeta })
      : z.object({ data: dataSchema });
    const errorResponse = { description: 'Error', content: { 'application/json': { schema: errorEnvelope } } };

    openApiRegistry.registerPath({
      method: spec.method,
      path: fullPath,
      summary: spec.summary,
      tags: [tag],
      security: spec.access === 'public' ? [] : [{ bearerAuth: [] }],
      description:
        spec.access === 'public' || spec.access === 'authenticated'
          ? `Access: ${spec.access}`
          : 'all' in spec.access
            ? `Requires all of: ${spec.access.all.join(', ')}`
            : `Requires any of: ${spec.access.any.join(', ')}`,
      request: {
        ...(spec.params && spec.params instanceof z.ZodObject ? { params: spec.params } : {}),
        ...(spec.query && spec.query instanceof z.ZodObject ? { query: spec.query } : {}),
        ...(spec.body ? { body: { content: { 'application/json': { schema: spec.body } } } } : {}),
      },
      responses: {
        [status]:
          status === 204
            ? { description: 'No content' }
            : spec.produces === 'text/csv'
              ? { description: 'CSV file', content: { 'text/csv': { schema: z.string() } } }
              : { description: 'Success', content: { 'application/json': { schema: successSchema } } },
        400: errorResponse,
        ...(spec.access === 'public' ? {} : { 401: errorResponse, 403: errorResponse }),
        default: errorResponse,
      },
    });
  }

  return { router, route, basePath };
}

export type ModuleRouter = ReturnType<typeof createModuleRouter>;
