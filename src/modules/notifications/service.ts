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

async function sendPush(userIds: string[], payload: NotificationPayload): Promise<void> {
  if (!pushEnabled) return;
  const subs = await prisma.pushSubscription.findMany({ where: { userId: { in: userIds } } });
  const message = JSON.stringify({ title: payload.title, body: payload.body, url: payload.link ?? '/', tag: payload.type });
  await Promise.allSettled(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, message, { TTL: 24 * 3600 });
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          await prisma.pushSubscription.deleteMany({ where: { id: s.id } });
          logger.info({ subscriptionId: s.id }, 'Pruned expired push subscription');
        } else {
          logger.warn({ err, subscriptionId: s.id }, 'Web push failed');
        }
      }
    }),
  );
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
