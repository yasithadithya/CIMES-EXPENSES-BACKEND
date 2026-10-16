import webpush from 'web-push';
import { env } from '../../config/env';
import { prisma } from '../../core/db';
import { skipTake } from '../../core/http';
import { logger } from '../../core/logger';
import { renderEmail, sendMail } from './mailer';

const pushEnabled = !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
if (pushEnabled) {
  webpush.setVapidDetails(env.VAPID_SUBJECT as string, env.VAPID_PUBLIC_KEY as string, env.VAPID_PRIVATE_KEY as string);
} else {
  logger.warn('VAPID keys missing: web push disabled');
}

export interface NotificationPayload {
  type: string;
  title: string;
  body: string;
  /** App-relative deep link, e.g. /m/expenses/<id> */
  link?: string;
  /** Extra lines for the email body. */
  emailLines?: string[];
}

export interface Channels {
  inApp?: boolean;
  push?: boolean;
  email?: boolean;
}

/**
 * Delivers a notification to users on all channels. Never throws: failures are logged and must never
 * affect the business action that triggered them.
 */
export async function notify(userIds: string[], payload: NotificationPayload, channels: Channels = { inApp: true, push: true, email: true }): Promise<void> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return;
  try {
    const users = await prisma.user.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, email: true, fullName: true } });
    if (users.length === 0) return;

    if (channels.inApp !== false) {
      await prisma.notification.createMany({
        data: users.map((u) => ({ userId: u.id, type: payload.type, title: payload.title, body: payload.body, link: payload.link ?? null })),
      });
    }
    await Promise.allSettled([
      channels.push !== false ? sendPush(users.map((u) => u.id), payload) : Promise.resolve(),
      channels.email !== false ? sendEmails(users, payload) : Promise.resolve(),
    ]);
  } catch (err) {
    logger.error({ err, type: payload.type }, 'Notification delivery failed');
  }
}

export interface PushResult {
  subscriptionId: string;
  ok: boolean;
  /** HTTP status from the push service (e.g. 403 = VAPID key mismatch, 410 = expired). */
  statusCode?: number;
  message?: string;
}

async function sendPush(userIds: string[], payload: NotificationPayload): Promise<PushResult[]> {
  if (!pushEnabled) return [];
  const subs = await prisma.pushSubscription.findMany({ where: { userId: { in: userIds } } });
  if (subs.length === 0) {
    logger.info({ userIds, type: payload.type }, 'Web push skipped: no subscriptions');
    return [];
  }
  const message = JSON.stringify({ title: payload.title, body: payload.body, url: payload.link ?? '/', tag: payload.type });
  const results = await Promise.all(
    subs.map(async (s): Promise<PushResult> => {
      try {
        // High urgency so Android delivers promptly even when the phone is idle (Doze).
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, message, { TTL: 24 * 3600, urgency: 'high' });
        return { subscriptionId: s.id, ok: true };
      } catch (err) {
        const e = err as { statusCode?: number; body?: string; message?: string };
        const msg = (e.body || e.message || 'Unknown error').slice(0, 300);
        if (e.statusCode === 404 || e.statusCode === 410) {
          await prisma.pushSubscription.deleteMany({ where: { id: s.id } });
          logger.info({ subscriptionId: s.id }, 'Pruned expired push subscription');
        } else {
          logger.warn({ subscriptionId: s.id, statusCode: e.statusCode, body: msg }, 'Web push failed');
        }
        return { subscriptionId: s.id, ok: false, statusCode: e.statusCode, message: msg };
      }
    }),
  );
  return results;
}

/** Delivery diagnostics for the caller's own devices. */
export async function pushStatus(userId: string) {
  const subscriptions = await prisma.pushSubscription.count({ where: { userId } });
  return { serverEnabled: pushEnabled, publicKey: vapidPublicKey, subscriptions };
}

/** Sends a test push to the caller's own devices and reports per-device results. */
export async function sendTestPush(userId: string, endpoint?: string) {
  // Look the device up before sending: an expired subscription is pruned during the send.
  const own = endpoint ? await prisma.pushSubscription.findUnique({ where: { endpoint }, select: { userId: true } }) : null;
  const results = await sendPush([userId], {
    type: 'push.test',
    title: 'CIMES test notification',
    body: 'Notifications are working on this device.',
    link: '/m/notifications',
  });
  return {
    serverEnabled: pushEnabled,
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).map((r) => ({ statusCode: r.statusCode ?? null, message: r.message ?? '' })),
    thisDeviceRegistered: !!own && own.userId === userId,
  };
}

async function sendEmails(users: { email: string; fullName: string }[], payload: NotificationPayload): Promise<void> {
  const url = payload.link ? `${env.WEB_ORIGIN}${payload.link}` : env.WEB_ORIGIN;
  await Promise.allSettled(
    users.map(async (u) => {
      const { html, text } = await renderEmail({
        heading: payload.title,
        lines: [`Hello ${u.fullName},`, payload.body, ...(payload.emailLines ?? [])],
        cta: { label: 'Open in CIMES', url },
      });
      await sendMail({ to: u.email, subject: payload.title, html, text });
    }),
  );
}

// ───────────── In-app queries ─────────────

export async function list(userId: string, q: { page: number; pageSize: number; unreadOnly?: boolean }) {
  const where = { userId, ...(q.unreadOnly ? { readAt: null } : {}) };
  const [rows, total] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q.page, q.pageSize) }),
    prisma.notification.count({ where }),
  ]);
  return { rows, total };
}

export function unreadCount(userId: string) {
  return prisma.notification.count({ where: { userId, readAt: null } });
}

export async function markRead(userId: string, id: string): Promise<void> {
  await prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } });
}

export async function markAllRead(userId: string): Promise<number> {
  const r = await prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
  return r.count;
}

export async function subscribe(userId: string, sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string }): Promise<void> {
  // An endpoint belongs to one browser; re-subscribing moves it to the current user.
  await prisma.pushSubscription.upsert({
    where: { endpoint: sub.endpoint },
    create: { userId, endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, userAgent: sub.userAgent ?? null },
    update: { userId, p256dh: sub.p256dh, auth: sub.auth, userAgent: sub.userAgent ?? null },
  });
}

export async function unsubscribe(userId: string, endpoint: string): Promise<void> {
  await prisma.pushSubscription.deleteMany({ where: { endpoint, userId } });
}

export const vapidPublicKey = env.VAPID_PUBLIC_KEY ?? null;
