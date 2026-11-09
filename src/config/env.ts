import { z } from 'zod';

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v : undefined));

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().url(),
    DIRECT_URL: z.string().url(),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: z
      .string()
      .regex(/^\d+[smhd]$/, 'JWT_ACCESS_TTL must look like 15m, 1h, 30s')
      .default('15m'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
    WEB_ORIGIN: z.string().url(),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    R2_ACCOUNT_ID: optionalString,
    R2_ACCESS_KEY_ID: optionalString,
    R2_SECRET_ACCESS_KEY: optionalString,
    R2_BUCKET: optionalString,
    // Email, first match wins: Gmail API over HTTPS (GMAIL_*; works on hosts that block SMTP ports,
    // e.g. Render free), then SMTP (SMTP_USER/SMTP_PASS), then Resend. With none, emails are only logged.
    GMAIL_CLIENT_ID: optionalString,
    GMAIL_CLIENT_SECRET: optionalString,
    GMAIL_REFRESH_TOKEN: optionalString,
    SMTP_HOST: z.string().default('smtp.gmail.com'),
    SMTP_PORT: z.coerce.number().int().positive().default(465),
    SMTP_USER: optionalString,
    SMTP_PASS: optionalString,
    RESEND_API_KEY: optionalString,
    MAIL_FROM: z.string().min(3).default('CIMES <no-reply@example.com>'),
    MAIL_REPLY_TO: optionalString,
    VAPID_PUBLIC_KEY: optionalString,
    VAPID_PRIVATE_KEY: optionalString,
    VAPID_SUBJECT: optionalString,
    // Self-ping after this many idle minutes so the host doesn't put the server to sleep.
    // Falls back to RENDER_EXTERNAL_URL (set automatically on Render). Unset both to disable.
    KEEP_ALIVE_URL: optionalString.pipe(z.string().url().optional()),
    KEEP_ALIVE_IDLE_MINUTES: z.coerce.number().positive().default(14),
    SEED_ADMIN_USERNAME: optionalString,
    SEED_ADMIN_EMAIL: optionalString,
    SEED_ADMIN_PASSWORD: optionalString,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    const required = [
      'R2_ACCOUNT_ID',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'R2_BUCKET',
      'VAPID_PUBLIC_KEY',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT',
    ] as const;
    const gmail = env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN;
    if (!gmail && !(env.SMTP_USER && env.SMTP_PASS) && !env.RESEND_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['GMAIL_REFRESH_TOKEN'],
        message:
          'Configure email in production: GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN, SMTP_USER/SMTP_PASS or RESEND_API_KEY',
      });
    }
    for (const key of required) {
      if (!env[key]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} is required in production`,
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    // Logger depends on env, so print directly and crash.
    console.error(`\n❌ Invalid environment configuration:\n${lines.join('\n')}\n`);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export const isProd = env.NODE_ENV === 'production';
