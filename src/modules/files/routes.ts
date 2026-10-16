import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { createModuleRouter, created, idParams, mark, ok } from '../../core/http';
import * as files from './service';
import { localRead, localStorageEnabled, localWrite, verifyLocalToken } from './storage';

const m = createModuleRouter('/files', 'Files');

export const fileSchema = z.object({
  id: z.string().uuid(),
  originalName: z.string(),
  mimeType: z.string(),
  size: z.number().int(),
  kind: z.enum(['RECEIPT', 'PRODUCT_PHOTO', 'PAYMENT_SLIP', 'OTHER']),
  ownerType: z.string(),
  ownerId: z.string().uuid().nullable(),
  status: z.enum(['PENDING', 'READY']),
  uploadedById: z.string().uuid(),
  createdAt: z.string().datetime(),
});

m.route({
  method: 'post',
  path: '/presign',
  summary: 'Create a pending file and get a presigned upload URL (PUT, 10 min)',
  access: 'authenticated',
  body: z.object({
    originalName: z.string().trim().min(1).max(200),
    mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
    size: z.number().int().positive().max(files.MAX_FILE_BYTES, 'Files must be 10 MB or smaller'),
    kind: z.enum(['RECEIPT', 'PRODUCT_PHOTO', 'PAYMENT_SLIP', 'OTHER']),
    ownerType: z.string().trim().min(1).max(40),
  }),
  response: z.object({
    file: fileSchema,
    upload: z.object({
      method: z.literal('PUT'),
      url: z.string(),
      headers: z.record(z.string()),
      expiresAt: z.string().datetime(),
    }),
  }),
  handler: async ({ res, body, auth }) => created(res, await files.presign(auth, body)),
});

m.route({
  method: 'post',
  path: '/:id/confirm',
  summary: 'Confirm an upload (verifies size/type on storage) → READY',
  access: 'authenticated',
  params: idParams,
  response: fileSchema,
  status: 200,
  handler: async ({ res, params, auth }) => ok(res, await files.confirm(auth, params.id)),
});

m.route({
  method: 'get',
  path: '/:id/url',
  summary: 'Short-lived download URL (5 min), only if the caller can view the owning record',
  access: 'authenticated',
  params: idParams,
  response: z.object({ url: z.string(), expiresAt: z.string().datetime(), mimeType: z.string(), originalName: z.string() }),
  handler: async ({ res, params, auth }) => ok(res, await files.downloadUrl(auth, params.id)),
});

// ── Development-only local storage endpoints (token-authenticated, used when R2 is not configured) ──
if (localStorageEnabled) {
  const putLocal = async (req: Request, res: Response) => {
    const t = verifyLocalToken(String(req.params.token));
    const body = req.body as unknown;
    if (!t || t.op !== 'put' || !Buffer.isBuffer(body)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Invalid or expired upload URL' } });
      return;
    }
    const ct = (req.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (ct !== t.ct) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Content-Type does not match' } });
      return;
    }
    await localWrite(t.k, body, ct);
    res.status(200).end();
  };
  const getLocal = async (req: Request, res: Response) => {
    const t = verifyLocalToken(String(req.params.token));
    const f = t && t.op === 'get' ? await localRead(t.k) : null;
    if (!f) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
      return;
    }
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${(t?.n ?? 'file').replace(/["\\]/g, '')}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(f.data);
  };
  const publicMarker = mark((_req, _res, next) => next(), 'public');
  m.router.put('/local/:token', publicMarker, express.raw({ type: '*/*', limit: '11mb' }), (req, res, next) => {
    putLocal(req, res).catch(next);
  });
  m.router.get('/local/:token', publicMarker, (req, res, next) => {
    getLocal(req, res).catch(next);
  });
}

export const filesRoutes = m;
