import type { RequestHandler } from 'express';
import { prisma } from '../db';
import { ForbiddenError, UnauthenticatedError } from '../http/errors';
import { mark } from '../http/markers';
import type { PermissionKey } from '../permissions/registry';
import type { AuthContext } from './context';
import { verifyAccessToken } from './jwt';
import { loadPermissions } from './permissionCache';

/** Routes a user with `mustChangePassword` may still call. */
const MUST_CHANGE_PASSWORD_ALLOWED = new Set(['/api/v1/auth/me', '/api/v1/auth/change-password', '/api/v1/auth/logout']);

export const authenticate: RequestHandler = mark((req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    next(new UnauthenticatedError());
    return;
  }
  const payload = verifyAccessToken(header.slice(7));
  if (!payload) {
    next(new UnauthenticatedError('Access token is invalid or expired'));
    return;
  }
  prisma.user
    .findUnique({
      where: { id: payload.sub },
      select: { id: true, username: true, email: true, fullName: true, isActive: true, tokenVersion: true, mustChangePassword: true },
    })
    .then(async (user) => {
      if (!user || !user.isActive || user.tokenVersion !== payload.ver) {
        throw new UnauthenticatedError('Session is no longer valid');
      }
      const permissions = await loadPermissions(user.id);
      const ctx: AuthContext = {
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          fullName: user.fullName,
          mustChangePassword: user.mustChangePassword,
        },
        permissions,
        ip: req.ip,
        userAgent: req.get('user-agent') ?? undefined,
      };
      req.auth = ctx;
      if (user.mustChangePassword && !MUST_CHANGE_PASSWORD_ALLOWED.has(req.baseUrl + req.path)) {
        throw new ForbiddenError('You must change your password before continuing', { reason: 'MUST_CHANGE_PASSWORD' });
      }
      next();
    })
    .catch(next);
}, 'authenticate');

/** Caller must hold ALL of the given permissions. With no keys, any authenticated user passes. */
export function requirePermission(...keys: PermissionKey[]): RequestHandler {
  return mark((req, _res, next) => {
    const ctx = req.auth;
    if (!ctx) {
      next(new UnauthenticatedError());
      return;
    }
    const missing = keys.filter((k) => !ctx.permissions.has(k));
    if (missing.length > 0) {
      next(new ForbiddenError(undefined, { missing }));
      return;
    }
    next();
  }, 'permission');
}

/** Caller must hold ANY of the given permissions. */
export function requireAnyPermission(...keys: PermissionKey[]): RequestHandler {
  return mark((req, _res, next) => {
    const ctx = req.auth;
    if (!ctx) {
      next(new UnauthenticatedError());
      return;
    }
    if (!keys.some((k) => ctx.permissions.has(k))) {
      next(new ForbiddenError(undefined, { anyOf: keys }));
      return;
    }
    next();
  }, 'permission');
}

/** Explicit marker for routes that require only authentication (e.g. own profile, own notifications). */
export const authenticatedOnly: RequestHandler = requirePermission();

export function requireAuth(req: { auth?: AuthContext }): AuthContext {
  if (!req.auth) throw new UnauthenticatedError();
  return req.auth;
}
