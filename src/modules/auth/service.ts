import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { loadPermissions, signAccessToken } from '../../core/auth';
import { prisma, type Db } from '../../core/db';
import { BusinessRuleError, UnauthenticatedError, ValidationError, fieldError } from '../../core/http';
import { logger } from '../../core/logger';
import { recordAudit, type AuditActor } from '../audit';
import { renderEmail, sendMail } from '../notifications';
import { burnPasswordCheck, hashPassword, verifyPassword } from './password';
import { generateOpaqueToken, hashToken } from './tokens';

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;
const RESET_TOKEN_MINUTES = 30;
/** Admin-issued "set your password" links (new users) live longer than self-service resets. */
export const SETUP_TOKEN_MINUTES = 24 * 60;

export interface ClientInfo {
  ip?: string;
  userAgent?: string;
}

const sessionUserSelect = {
  id: true,
  username: true,
  email: true,
  fullName: true,
  phone: true,
  mustChangePassword: true,
  tokenVersion: true,
  roles: { select: { role: { select: { id: true, name: true, isActive: true } } } },
} as const;

async function sessionUser(userId: string) {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: sessionUserSelect });
  const permissions = [...(await loadPermissions(u.id))].sort();
  return {
    user: {
      id: u.id,
      username: u.username,
      email: u.email,
      fullName: u.fullName,
      phone: u.phone,
      mustChangePassword: u.mustChangePassword,
      roles: u.roles.filter((r) => r.role.isActive).map((r) => ({ id: r.role.id, name: r.role.name })),
    },
    permissions,
    tokenVersion: u.tokenVersion,
  };
}

async function issueRefreshToken(db: Db, userId: string, familyId: string, client: ClientInfo) {
  const token = generateOpaqueToken();
  const row = await db.refreshToken.create({
    data: {
      userId,
      tokenHash: hashToken(token),
      familyId,
      expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
      userAgent: client.userAgent?.slice(0, 500) ?? null,
      ip: client.ip ?? null,
    },
  });
  return { token, id: row.id, expiresAt: row.expiresAt };
}

export interface SessionResult {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
  user: Awaited<ReturnType<typeof sessionUser>>['user'];
  permissions: string[];
}

export async function login(identifier: string, password: string, client: ClientInfo): Promise<SessionResult> {
  const id = identifier.trim().toLowerCase();
  const user = await prisma.user.findFirst({ where: { OR: [{ username: id }, { email: id }] } });
  const actor: AuditActor = { actorId: user?.id ?? null, ip: client.ip, userAgent: client.userAgent };
  const invalid = new UnauthenticatedError('Invalid username/email or password');

  if (!user) {
    await burnPasswordCheck(password);
    await recordAudit(prisma, { ...actor, action: 'auth.login.failed', entityType: 'User', after: { identifier: id, reason: 'unknown_user' } });
    throw invalid;
  }

  if (user.lockedUntil && user.lockedUntil > new Date()) {
    await recordAudit(prisma, { ...actor, action: 'auth.login.failed', entityType: 'User', entityId: user.id, after: { reason: 'locked' } });
    throw new UnauthenticatedError(`Account is locked after too many failed attempts. Try again after ${LOCK_MINUTES} minutes.`);
  }

  const valid = await verifyPassword(user.passwordHash, password);
  if (!valid) {
    const failed = user.failedLoginCount + 1;
    const lock = failed >= MAX_FAILED_LOGINS;
    await prisma.user.update({
      where: { id: user.id },
      data: lock
        ? { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) }
        : { failedLoginCount: failed },
    });
    await recordAudit(prisma, {
      ...actor,
      action: lock ? 'auth.account.locked' : 'auth.login.failed',
      entityType: 'User',
      entityId: user.id,
      after: { reason: 'bad_password', failedCount: failed },
    });
    throw invalid;
  }

  if (!user.isActive) {
    await recordAudit(prisma, { ...actor, action: 'auth.login.failed', entityType: 'User', entityId: user.id, after: { reason: 'inactive' } });
    throw invalid;
  }

  const refresh = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
    const rt = await issueRefreshToken(tx, user.id, randomUUID(), client);
    await recordAudit(tx, { ...actor, action: 'auth.login.succeeded', entityType: 'User', entityId: user.id });
    return rt;
  });

  const s = await sessionUser(user.id);
  return {
    accessToken: signAccessToken({ sub: user.id, ver: s.tokenVersion }),
    refreshToken: refresh.token,
    refreshExpiresAt: refresh.expiresAt,
    user: s.user,
    permissions: s.permissions,
  };
}

/**
 * A token that was rotated this recently is still accepted. Two windows refreshing at once, or a
 * response lost when the app is closed or the network drops, re-send the previous cookie; without
 * this the whole session was revoked as "reuse" and the user was logged out.
 */
const ROTATION_GRACE_MS = 2 * 60_000;

/** True while the session (token family) still has a live token, i.e. it was not logged out or revoked. */
async function familyIsActive(familyId: string, now: Date): Promise<boolean> {
  const live = await prisma.refreshToken.count({ where: { familyId, revokedAt: null, expiresAt: { gt: now } } });
  return live > 0;
}

/**
 * Rotates the refresh token. Presenting an already-revoked token revokes the whole family (reuse detection),
 * except within ROTATION_GRACE_MS of a normal rotation.
 */
export async function refresh(presented: string | undefined, client: ClientInfo): Promise<SessionResult> {
  if (!presented) throw new UnauthenticatedError('No refresh token');
  const tokenHash = hashToken(presented);
  const existing = await prisma.refreshToken.findUnique({ where: { tokenHash } });
  if (!existing) throw new UnauthenticatedError('Invalid refresh token');

  const now = new Date();
  const inGrace =
    !!existing.revokedAt &&
    !!existing.replacedById &&
    now.getTime() - existing.revokedAt.getTime() <= ROTATION_GRACE_MS &&
    (await familyIsActive(existing.familyId, now));
  if (inGrace) {
    logger.info({ userId: existing.userId, familyId: existing.familyId }, 'Recently rotated refresh token re-sent; accepted within grace period');
  }
  if (existing.revokedAt && !inGrace) {
    await revokeFamily(existing.familyId);
    await recordAudit(prisma, {
      actorId: existing.userId,
      ip: client.ip,
      userAgent: client.userAgent,
      action: 'auth.refresh.reuse_detected',
      entityType: 'User',
      entityId: existing.userId,
      after: { familyId: existing.familyId },
    });
    logger.warn({ userId: existing.userId, familyId: existing.familyId }, 'Refresh token reuse detected; family revoked');
    throw new UnauthenticatedError('Refresh token reuse detected. Please sign in again.');
  }
  if (existing.expiresAt <= now) throw new UnauthenticatedError('Refresh token expired');

  const user = await prisma.user.findUnique({ where: { id: existing.userId } });
  if (!user || !user.isActive) {
    await revokeFamily(existing.familyId);
    throw new UnauthenticatedError('Session is no longer valid');
  }

  const next = await prisma.$transaction(async (tx) => {
    const rt = await issueRefreshToken(tx, user.id, existing.familyId, client);
    // Conditional revoke: if a concurrent request rotated this token a moment ago, nothing is updated.
    // That is the same harmless case as the grace period, so this request still gets its own new token.
    await tx.refreshToken.updateMany({
      where: { id: existing.id, revokedAt: null },
      data: { revokedAt: now, replacedById: rt.id },
    });
    return rt;
  });

  const s = await sessionUser(user.id);
  return {
    accessToken: signAccessToken({ sub: user.id, ver: s.tokenVersion }),
    refreshToken: next.token,
    refreshExpiresAt: next.expiresAt,
    user: s.user,
    permissions: s.permissions,
  };
}

async function revokeFamily(familyId: string): Promise<void> {
  await prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function logout(presented: string | undefined, actor: AuditActor): Promise<void> {
  if (!presented) return;
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(presented) } });
  if (!row) return;
  // Revoke the whole session: the grace period can leave more than one live token in a family.
  await revokeFamily(row.familyId);
  await recordAudit(prisma, { ...actor, actorId: actor.actorId ?? row.userId, action: 'auth.logout', entityType: 'User', entityId: row.userId });
}

export async function me(userId: string) {
  const s = await sessionUser(userId);
  return { user: s.user, permissions: s.permissions };
}

/**
 * Changes the caller's password, clears mustChangePassword, revokes all other refresh tokens
 * and bumps tokenVersion (killing other access tokens). Returns a fresh access token for this session.
 */
export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
  currentRefreshToken: string | undefined,
  actor: AuditActor,
): Promise<{ accessToken: string }> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!(await verifyPassword(user.passwordHash, currentPassword))) {
    throw fieldError('currentPassword', 'Current password is incorrect');
  }
  if (currentPassword === newPassword) {
    throw fieldError('newPassword', 'New password must be different from the current password');
  }
  const passwordHash = await hashPassword(newPassword);
  const keepId = currentRefreshToken
    ? (await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(currentRefreshToken) } }))?.id
    : undefined;

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: userId },
      data: { passwordHash, mustChangePassword: false, tokenVersion: { increment: 1 } },
    });
    await tx.refreshToken.updateMany({
      where: { userId, revokedAt: null, ...(keepId ? { id: { not: keepId } } : {}) },
      data: { revokedAt: new Date() },
    });
    await recordAudit(tx, { ...actor, action: 'auth.password.changed', entityType: 'User', entityId: userId });
    return u;
  });
  return { accessToken: signAccessToken({ sub: userId, ver: updated.tokenVersion }) };
}

/** Creates a single-use password token (stored hashed) and returns the raw token. */
export async function createPasswordToken(db: Db, userId: string, minutes: number): Promise<string> {
  const token = generateOpaqueToken();
  await db.passwordResetToken.create({
    data: { userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + minutes * 60_000) },
  });
  return token;
}

export function passwordLink(token: string): string {
  return `${env.WEB_ORIGIN}/reset-password?token=${encodeURIComponent(token)}`;
}

export async function sendPasswordSetupEmail(user: { email: string; fullName: string; username: string }, token: string): Promise<void> {
  const { html, text } = await renderEmail({
    heading: 'Set your password',
    lines: [
      `Hello ${user.fullName},`,
      `An account has been created for you on the CIMES Expense Management System. Your username is "${user.username}".`,
      `Use the button below to set your password. The link is valid for ${SETUP_TOKEN_MINUTES / 60} hours and can be used once.`,
    ],
    cta: { label: 'Set password', url: passwordLink(token) },
  });
  await sendMail({ to: user.email, subject: 'Set your CIMES password', html, text });
}

/** Always resolves (no user enumeration). */
export async function forgotPassword(identifier: string, client: ClientInfo): Promise<void> {
  const id = identifier.trim().toLowerCase();
  const user = await prisma.user.findFirst({ where: { OR: [{ username: id }, { email: id }], isActive: true } });
  if (!user) return;
  const token = await createPasswordToken(prisma, user.id, RESET_TOKEN_MINUTES);
  await recordAudit(prisma, {
    actorId: user.id,
    ip: client.ip,
    userAgent: client.userAgent,
    action: 'auth.password.reset_requested',
    entityType: 'User',
    entityId: user.id,
  });
  const { html, text } = await renderEmail({
    heading: 'Reset your password',
    lines: [
      `Hello ${user.fullName},`,
      'We received a request to reset your CIMES password.',
      `The link below is valid for ${RESET_TOKEN_MINUTES} minutes and can be used once. If you did not request this, you can ignore this email.`,
    ],
    cta: { label: 'Reset password', url: passwordLink(token) },
  });
  void sendMail({ to: user.email, subject: 'Reset your CIMES password', html, text });
}

export async function resetPassword(token: string, newPassword: string, client: ClientInfo): Promise<void> {
  const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!row || row.usedAt || row.expiresAt <= new Date()) {
    throw new BusinessRuleError('This password link is invalid or has expired. Please request a new one.');
  }
  const user = await prisma.user.findUnique({ where: { id: row.userId } });
  if (!user || !user.isActive) throw new BusinessRuleError('This password link is invalid or has expired. Please request a new one.');
  const passwordHash = await hashPassword(newPassword);
  await prisma.$transaction(async (tx) => {
    const used = await tx.passwordResetToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
    if (used.count !== 1) throw new ValidationError('This password link has already been used.');
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null, tokenVersion: { increment: 1 } },
    });
    await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    // Invalidate any other outstanding reset links
    await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
    await recordAudit(tx, {
      actorId: user.id,
      ip: client.ip,
      userAgent: client.userAgent,
      action: 'auth.password.reset',
      entityType: 'User',
      entityId: user.id,
    });
  });
}
