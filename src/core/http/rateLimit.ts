import type { Request } from 'express';
import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';
import { logger } from '../logger';

interface LimiterOptions {
  /** Short name shown in logs, e.g. "auth.login". */
  name: string;
  windowMs: number;
  limit: number;
  message: string;
}

function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(', ') : v;
}

/**
 * express-rate-limit with a warning log on every 429.
 * The log shows which IP the limit was counted against plus the raw proxy headers,
 * so a wrong TRUST_PROXY (every user sharing one proxy IP) is easy to spot.
 */
export function rateLimiter({ name, windowMs, limit, message }: LimiterOptions): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => {
      logger.warn(
        {
          limiter: name,
          path: req.originalUrl,
          keyIp: req.ip,
          ips: req.ips,
          xForwardedFor: header(req, 'x-forwarded-for'),
          xRealIp: header(req, 'x-real-ip'),
          xVercelForwardedFor: header(req, 'x-vercel-forwarded-for'),
          cfConnectingIp: header(req, 'cf-connecting-ip'),
          limit,
          windowMs,
        },
        'rate limit hit (429)',
      );
      res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message } });
    },
  });
}
