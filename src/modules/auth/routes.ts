import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { isProd } from '../../config/env';
import { createModuleRouter, ok } from '../../core/http';
import { actorFrom } from '../audit';
import {
  changePasswordBody,
  forgotPasswordBody,
  loginBody,
  meSchema,
  resetPasswordBody,
  sessionSchema,
} from './schemas';
import * as auth from './service';

export const REFRESH_COOKIE = 'cimes_rt';
const COOKIE_PATH = '/api/v1/auth';

function limiter(windowMinutes: number, limit: number) {
  return rateLimit({
    windowMs: windowMinutes * 60_000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Please try again later.' } });
    },
  });
}

const loginLimiter = limiter(15, 20);
const forgotLimiter = limiter(15, 5);
const refreshLimiter = limiter(1, 30);

function client(req: Request): auth.ClientInfo {
  return { ip: req.ip, userAgent: req.get('user-agent') ?? undefined };
}

function readRefreshCookie(req: Request): string | undefined {
  const v: unknown = (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function setRefreshCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: COOKIE_PATH,
    expires: expiresAt,
  });
}

function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, { httpOnly: true, secure: isProd, sameSite: 'lax', path: COOKIE_PATH });
}

const m = createModuleRouter('/auth', 'Auth');

m.route({
  method: 'post',
  path: '/login',
  summary: 'Sign in with username or email',
  access: 'public',
  before: [loginLimiter],
  body: loginBody,
  response: sessionSchema,
  status: 200,
  handler: async ({ req, res, body }) => {
    const s = await auth.login(body.identifier, body.password, client(req));
    setRefreshCookie(res, s.refreshToken, s.refreshExpiresAt);
    ok(res, { accessToken: s.accessToken, user: s.user, permissions: s.permissions });
  },
});

m.route({
  method: 'post',
  path: '/refresh',
  summary: 'Rotate the refresh token (cookie) and get a new access token',
  access: 'public',
  before: [refreshLimiter],
  response: sessionSchema,
  status: 200,
  handler: async ({ req, res }) => {
    try {
      const s = await auth.refresh(readRefreshCookie(req), client(req));
      setRefreshCookie(res, s.refreshToken, s.refreshExpiresAt);
      ok(res, { accessToken: s.accessToken, user: s.user, permissions: s.permissions });
    } catch (err) {
      clearRefreshCookie(res);
      throw err;
    }
  },
});

m.route({
  method: 'post',
  path: '/logout',
  summary: 'Revoke the current refresh token',
  access: 'public',
  response: z.object({ success: z.literal(true) }),
  status: 200,
  handler: async ({ req, res }) => {
    await auth.logout(readRefreshCookie(req), actorFrom(req.auth, client(req)));
    clearRefreshCookie(res);
    ok(res, { success: true as const });
  },
});

m.route({
  method: 'get',
  path: '/me',
  summary: 'Current user and effective permissions',
  access: 'authenticated',
  response: meSchema,
  handler: async ({ res, auth: ctx }) => ok(res, await auth.me(ctx.user.id)),
});

m.route({
  method: 'post',
  path: '/change-password',
  summary: 'Change own password',
  access: 'authenticated',
  body: changePasswordBody,
  response: z.object({ accessToken: z.string() }),
  status: 200,
  handler: async ({ req, res, body, auth: ctx }) => {
    const result = await auth.changePassword(
      ctx.user.id,
      body.currentPassword,
      body.newPassword,
      readRefreshCookie(req),
      actorFrom(ctx),
    );
    ok(res, result);
  },
});

m.route({
  method: 'post',
  path: '/forgot-password',
  summary: 'Request a password reset email (always succeeds)',
  access: 'public',
  before: [forgotLimiter],
  body: forgotPasswordBody,
  response: z.object({ success: z.literal(true) }),
  status: 200,
  handler: async ({ req, res, body }) => {
    await auth.forgotPassword(body.identifier, client(req));
    ok(res, { success: true as const });
  },
});

m.route({
  method: 'post',
  path: '/reset-password',
  summary: 'Set a new password using a reset/setup token',
  access: 'public',
  before: [forgotLimiter],
  body: resetPasswordBody,
  response: z.object({ success: z.literal(true) }),
  status: 200,
  handler: async ({ req, res, body }) => {
    await auth.resetPassword(body.token, body.newPassword, client(req));
    ok(res, { success: true as const });
  },
});

export const authRoutes = m;
