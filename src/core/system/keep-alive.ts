import type { RequestHandler } from 'express';
import { env } from '../../config/env';
import { logger } from '../logger';

/**
 * Keeps the server awake on hosts that sleep after a period without inbound traffic (e.g. Render free).
 * Every request marks the server as active. When nothing has come in for KEEP_ALIVE_IDLE_MINUTES,
 * the server calls its own public health URL, which goes through the host's proxy and counts as traffic.
 */

let lastActivity = Date.now();

/** Express middleware: records the time of every incoming request. */
export const trackActivity: RequestHandler = (_req, _res, next) => {
  lastActivity = Date.now();
  next();
};

/** Starts the idle check. Returns a stop function, or undefined when no public URL is configured. */
export function startKeepAlive(): (() => void) | undefined {
  const baseUrl = env.KEEP_ALIVE_URL ?? process.env.RENDER_EXTERNAL_URL;
  if (!baseUrl) {
    logger.info('Keep-alive disabled (set KEEP_ALIVE_URL to enable)');
    return undefined;
  }

  const pingUrl = `${baseUrl.replace(/\/+$/, '')}/api/v1/health`;
  const idleMs = env.KEEP_ALIVE_IDLE_MINUTES * 60_000;
  let pinging = false;

  const check = async () => {
    if (pinging || Date.now() - lastActivity < idleMs) return;
    pinging = true;
    try {
      const res = await fetch(pingUrl, { signal: AbortSignal.timeout(30_000) });
      logger.info({ status: res.status }, 'Keep-alive ping sent after inactivity');
    } catch (err) {
      logger.warn({ err }, 'Keep-alive ping failed');
    } finally {
      // Reset even on failure so a broken URL is retried once per idle window, not every check.
      lastActivity = Date.now();
      pinging = false;
    }
  };

  const timer = setInterval(() => void check(), 30_000);
  timer.unref();
  logger.info({ pingUrl, idleMinutes: env.KEEP_ALIVE_IDLE_MINUTES }, 'Keep-alive enabled');
  return () => clearInterval(timer);
}
