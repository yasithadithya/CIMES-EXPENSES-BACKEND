# cimes-api

Backend for **CIMES (PVT) LTD** — the Expense Management System and the foundation for CIMES Planner.
A **modular monolith**: core modules (auth, users, roles/RBAC, audit, files, notifications, settings) have no
dependency on the expense module; CIMES Planner will be added later as new modules in the same app and database.

**Stack:** Node 20+, TypeScript (strict), Express, Zod (validation + OpenAPI via `@asteasolutions/zod-to-openapi`),
Prisma on PostgreSQL (Supabase, used as plain Postgres), argon2 passwords, JWT access + rotating refresh tokens,
Cloudflare R2 (S3 presigned URLs), Resend (email), Web Push (VAPID), pino.

## Setup

```bash
npm install
cp .env.example .env           # then fill in values (see below)
npx prisma migrate deploy      # or `npm run db:migrate` while developing
npm run db:seed                # permissions, system roles, admin user, categories, default reference format, sample matrix
npm run db:seed:demo           # OPTIONAL local demo users (password = SEED_DEMO_PASSWORD)
npm run dev                    # http://localhost:4000
```

The admin user from `SEED_ADMIN_*` must change their password on first login.

### Environment

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Supabase **pooled** connection (port 6543) with `?pgbouncer=true` |
| `DIRECT_URL` | Supabase **direct** connection (port 5432) — used by migrations |
| `TEST_DATABASE_URL` | Separate database for `npm test` (**wiped** by tests) |
| `JWT_ACCESS_SECRET` | ≥ 32 random chars. `JWT_ACCESS_TTL` default `15m`, `REFRESH_TOKEN_TTL_DAYS` default 7 |
| `WEB_ORIGIN` | Web app origin (CORS + links in emails), e.g. `http://localhost:3000` |
| `TRUST_PROXY` | Number of reverse-proxy hops in production (e.g. `1`) so rate limits and audit IPs are correct |
| `R2_*` | Cloudflare R2 (private bucket). **Without R2 in development**, files are stored in `./.uploads` via signed local URLs |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` | Email through the Gmail API over HTTPS. Takes priority over SMTP and works on hosts that block SMTP ports (Render free). Get the token with `npm run gmail:auth` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | Email through SMTP, e.g. Gmail with an App Password (default host smtp.gmail.com:465). Used when user and password are set |
| `RESEND_API_KEY` | Email through Resend, used only when SMTP is not configured. With neither, emails are logged instead of sent (development) |
| `MAIL_FROM`, `MAIL_REPLY_TO` | Sender (with Gmail it must be the Gmail address, or Gmail rewrites it) and optional reply-to address. Test with `npm run mail:test -- you@example.com` |
| `VAPID_*` | `npx web-push generate-vapid-keys`. The public key also goes to the web app |
| `SEED_ADMIN_*` | First admin account created by the seed |

Invalid or missing variables crash on startup with a clear message. In `production`, R2, Resend and VAPID are required.

**R2 bucket CORS** (needed for browser uploads): allow `PUT` and `GET` from `WEB_ORIGIN` with header `Content-Type`.

## Scripts

| Script | |
|---|---|
| `npm run dev` | Watch mode (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` and run |
| `npm run typecheck` / `npm run lint` | Strict TS / ESLint |
| `npm test` | Vitest: approval rule resolution, step progression, self-approval, concurrency, reference templates and sequence uniqueness (needs `TEST_DATABASE_URL`) |
| `npm run check:routes` | Fails if any route lacks authenticate + permission + validation (public auth allow-list excepted) |
| `npm run db:migrate` / `db:deploy` / `db:seed` / `db:seed:demo` | Prisma |

## API

- Base path `/api/v1`, JSON only. OpenAPI: `GET /api/v1/openapi.json` (the web app generates its types from it).
- Success `{ data, meta? }`, error `{ error: { code, message, details? } }`.
- Every route: `authenticate → requirePermission → validate → handler → service` (built by `createModuleRouter().route()`).
- Example requests: `requests/*.http` (VS Code REST Client). Replace `Admin12345` with your admin password.

## Structure

```
src/
  app.ts, server.ts, bootstrap.ts     app assembly, startup/shutdown, module wiring
  config/env.ts                       Zod-validated env
  core/                               http (errors, validate, route helper, CSV), auth, permissions registry,
                                      events (typed bus), db, logger, openapi, system (health)
  modules/
    auth, users, roles, audit, files, notifications, settings      core modules
    expense/                                                         expense domain
      projects, categories, expenses, approvals (matrix + engine),
      references (template + sequence), payments, reports, notifications (event → recipients)
prisma/   schema, migrations, seed
tests/    Vitest
```

**Adding a module (e.g. CIMES Planner):** add permission keys to `core/permissions/registry.ts`, create
`src/modules/<name>/` with `routes.ts` + `index.ts`, register its router in `app.ts` and any event handlers or
file-owner policies in `bootstrap.ts`. Import other modules only through their `index.ts`.

## Deployment

Not deployed yet (hosting to be decided). A production image is provided:

```bash
docker build -t cimes-api .
docker run --env-file .env -p 4000:4000 cimes-api
# before starting a new release:
docker run --env-file .env cimes-api npx prisma migrate deploy
docker run --env-file .env cimes-api node dist/prisma/seed.js
```

Production notes: refresh cookie is `Secure` + `HttpOnly` + `SameSite=Lax` scoped to `/api/v1/auth`; CORS is
locked to `WEB_ORIGIN`; set `TRUST_PROXY`; logs are JSON (pino); SIGTERM drains connections. The permission cache
is in-process (60 s): run a **single instance** or add a shared cache before scaling out.
