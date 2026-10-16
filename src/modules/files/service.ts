import { randomUUID } from 'node:crypto';
import type { FileKind, Prisma } from '@prisma/client';
import type { AuthContext } from '../../core/auth';
import { prisma, type Db } from '../../core/db';
import { BusinessRuleError, ForbiddenError, NotFoundError, ValidationError } from '../../core/http';
import { recordAudit, actorFrom } from '../audit';
import { ownerPolicy } from './owners';
import { GET_TTL_SECONDS, PUT_TTL_SECONDS, storage } from './storage';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const ALLOWED_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

export const fileSelect = {
  id: true,
  originalName: true,
  mimeType: true,
  size: true,
  kind: true,
  ownerType: true,
  ownerId: true,
  status: true,
  uploadedById: true,
  createdAt: true,
} as const satisfies Prisma.FileSelect;

export type FileDto = Prisma.FileGetPayload<{ select: typeof fileSelect }>;

export async function presign(
  auth: AuthContext,
  input: { originalName: string; mimeType: string; size: number; kind: FileKind; ownerType: string },
) {
  const policy = ownerPolicy(input.ownerType);
  if (!policy) throw new ValidationError(`Unknown owner type: ${input.ownerType}`);
  if (!policy.canUpload(auth)) throw new ForbiddenError('You cannot upload files for this record type');
  if (!policy.kinds.includes(input.kind)) throw new ValidationError(`File kind ${input.kind} is not allowed for ${input.ownerType}`);
  const ext = ALLOWED_MIME[input.mimeType];
  if (!ext) throw new ValidationError('Only JPEG, PNG, WebP and PDF files are allowed');
  if (input.size > MAX_FILE_BYTES) throw new ValidationError('Files must be 10 MB or smaller');

  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `${input.ownerType.toLowerCase()}/${yyyy}/${mm}/${randomUUID()}.${ext}`;
  const file = await prisma.file.create({
    data: {
      key,
      originalName: input.originalName.slice(0, 200),
      mimeType: input.mimeType,
      size: input.size,
      kind: input.kind,
      ownerType: input.ownerType,
      uploadedById: auth.user.id,
    },
    select: fileSelect,
  });
  const put = await storage.presignPut(key, input.mimeType, input.size);
  return {
    file,
    upload: { method: 'PUT' as const, url: put.url, headers: put.headers, expiresAt: new Date(Date.now() + PUT_TTL_SECONDS * 1000) },
  };
}

/** Verifies the uploaded object (HEAD) matches the declared size/type, then marks the file READY. */
export async function confirm(auth: AuthContext, id: string): Promise<FileDto> {
  const f = await prisma.file.findUnique({ where: { id } });
  if (!f) throw new NotFoundError('File not found');
  if (f.uploadedById !== auth.user.id) throw new ForbiddenError('You can only confirm your own uploads');
  if (f.status === 'READY') return prisma.file.findUniqueOrThrow({ where: { id }, select: fileSelect });

  const head = await storage.head(f.key);
  if (!head) throw new BusinessRuleError('The file has not been uploaded yet');
  if (head.size !== f.size || head.size > MAX_FILE_BYTES) {
    throw new BusinessRuleError('Uploaded file size does not match the declared size');
  }
  const ct = head.contentType?.split(';')[0]?.trim().toLowerCase();
  if (ct !== f.mimeType) throw new BusinessRuleError('Uploaded file type does not match the declared type');

  const updated = await prisma.file.update({ where: { id }, data: { status: 'READY' }, select: fileSelect });
  await recordAudit(prisma, {
    ...actorFrom(auth),
    action: 'file.uploaded',
    entityType: 'File',
    entityId: id,
    after: { originalName: f.originalName, mimeType: f.mimeType, size: f.size, kind: f.kind, ownerType: f.ownerType },
  });
  return updated;
}

export async function canViewFile(auth: AuthContext, f: { ownerType: string; ownerId: string | null; uploadedById: string }): Promise<boolean> {
  if (!f.ownerId) return f.uploadedById === auth.user.id;
  const policy = ownerPolicy(f.ownerType);
  return policy ? policy.canView(auth, f.ownerId) : false;
}

/** Short-lived download URL, only if the caller can view the owning entity. */
export async function downloadUrl(auth: AuthContext, id: string) {
  const f = await prisma.file.findUnique({ where: { id } });
  if (!f || f.status !== 'READY') throw new NotFoundError('File not found');
  if (!(await canViewFile(auth, f))) throw new NotFoundError('File not found');
  const url = await storage.presignGet(f.key, f.originalName);
  return { url, expiresAt: new Date(Date.now() + GET_TTL_SECONDS * 1000), mimeType: f.mimeType, originalName: f.originalName };
}

/**
 * Attaches READY files (uploaded by `uploaderId`) to an owner. Files currently attached to the owner but not
 * in `fileIds` are detached (ownerId=null); nothing is ever hard-deleted. Use inside the owner's transaction.
 */
export async function syncAttachments(
  db: Db,
  opts: { ownerType: string; ownerId: string; fileIds: string[]; uploaderId: string; kinds?: FileKind[] },
): Promise<void> {
  const ids = [...new Set(opts.fileIds)];
  if (ids.length > 0) {
    const files = await db.file.findMany({ where: { id: { in: ids } } });
    if (files.length !== ids.length) throw new ValidationError('One or more attachments do not exist');
    for (const f of files) {
      if (f.status !== 'READY') throw new ValidationError(`Attachment "${f.originalName}" has not finished uploading`);
      if (f.ownerType !== opts.ownerType) throw new ValidationError(`Attachment "${f.originalName}" belongs to a different record type`);
      if (f.ownerId && f.ownerId !== opts.ownerId) throw new ValidationError(`Attachment "${f.originalName}" is attached elsewhere`);
      if (!f.ownerId && f.uploadedById !== opts.uploaderId) throw new ForbiddenError('You can only attach files you uploaded');
      if (opts.kinds && !opts.kinds.includes(f.kind)) throw new ValidationError(`Attachment "${f.originalName}" has the wrong kind`);
    }
    await db.file.updateMany({ where: { id: { in: ids }, ownerId: null }, data: { ownerId: opts.ownerId } });
  }
  await db.file.updateMany({
    where: { ownerType: opts.ownerType, ownerId: opts.ownerId, id: { notIn: ids }, ...(opts.kinds ? { kind: { in: opts.kinds } } : {}) },
    data: { ownerId: null },
  });
}

export function listForOwner(db: Db, ownerType: string, ownerId: string) {
  return db.file.findMany({ where: { ownerType, ownerId, status: 'READY' }, select: fileSelect, orderBy: { createdAt: 'asc' } });
}
