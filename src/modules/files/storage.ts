import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HeadObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env, isProd } from '../../config/env';
import { logger } from '../../core/logger';

export const PUT_TTL_SECONDS = 10 * 60;
export const GET_TTL_SECONDS = 5 * 60;

export interface ObjectHead {
  size: number;
  contentType?: string;
}

export interface StorageDriver {
  readonly name: 'r2' | 'local';
  presignPut(key: string, contentType: string, size: number): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(key: string, downloadName: string): Promise<string>;
  head(key: string): Promise<ObjectHead | null>;
}

// ───────────── Cloudflare R2 (private bucket, S3-compatible) ─────────────

function r2Driver(): StorageDriver {
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID as string, secretAccessKey: env.R2_SECRET_ACCESS_KEY as string },
    // AWS SDK ≥ 3.729 adds CRC32 checksums by default. In a presigned PUT that checksum is computed over an
    // empty body, so the browser's real upload is rejected. Only send checksums when an operation requires them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = env.R2_BUCKET as string;
  return {
    name: 'r2',
    async presignPut(key, contentType) {
      // Size is not signed into the URL (browsers set Content-Length themselves); confirm() checks it with HEAD.
      const url = await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: key, ContentType: contentType }), {
        expiresIn: PUT_TTL_SECONDS,
      });
      return { url, headers: { 'Content-Type': contentType } };
    },
    async presignGet(key, downloadName) {
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket,
          Key: key,
          ResponseContentDisposition: `inline; filename="${downloadName.replace(/["\\]/g, '')}"`,
        }),
        { expiresIn: GET_TTL_SECONDS },
      );
    },
    async head(key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType };
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404) return null;
        throw err;
      }
    },
  };
}

// ───────────── Local disk (development only, when R2 is not configured) ─────────────

const LOCAL_DIR = path.resolve(process.cwd(), '.uploads');

function sign(payload: string): string {
  return createHmac('sha256', env.JWT_ACCESS_SECRET).update(`local-file:${payload}`).digest('base64url');
}

/** Token = base64url(JSON{k,m,op,exp,ct?,n?}).sig */
export function createLocalToken(data: { k: string; op: 'put' | 'get'; exp: number; ct?: string; size?: number; n?: string }): string {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyLocalToken(token: string): { k: string; op: 'put' | 'get'; exp: number; ct?: string; size?: number; n?: string } | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { k: string; op: 'put' | 'get'; exp: number };
    if (data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function localPath(key: string): string {
  const p = path.resolve(LOCAL_DIR, key);
  if (!p.startsWith(LOCAL_DIR)) throw new Error('Invalid key');
  return p;
}

export async function localWrite(key: string, data: Buffer, contentType: string): Promise<void> {
  const p = localPath(key);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, data);
  await writeFile(`${p}.meta.json`, JSON.stringify({ contentType }));
}

export async function localRead(key: string): Promise<{ data: Buffer; contentType: string } | null> {
  try {
    const p = localPath(key);
    const [data, meta] = await Promise.all([readFile(p), readFile(`${p}.meta.json`, 'utf8')]);
    return { data, contentType: (JSON.parse(meta) as { contentType: string }).contentType };
  } catch {
    return null;
  }
}

function localDriver(): StorageDriver {
  // URLs are relative to the web origin; the Next.js proxy forwards /api/* to the API.
  const base = '/api/v1/files/local';
  return {
    name: 'local',
    async presignPut(key, contentType, size) {
      const t = createLocalToken({ k: key, op: 'put', exp: Date.now() + PUT_TTL_SECONDS * 1000, ct: contentType, size });
      return { url: `${base}/${t}`, headers: { 'Content-Type': contentType } };
    },
    async presignGet(key, downloadName) {
      const t = createLocalToken({ k: key, op: 'get', exp: Date.now() + GET_TTL_SECONDS * 1000, n: downloadName });
      return `${base}/${t}`;
    },
    async head(key) {
      try {
        const s = await stat(localPath(key));
        const meta = await localRead(key);
        return { size: s.size, contentType: meta?.contentType };
      } catch {
        return null;
      }
    },
  };
}

const r2Configured = !!(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET);

export const storage: StorageDriver = r2Configured ? r2Driver() : localDriver();
export const localStorageEnabled = !r2Configured && !isProd;

if (!r2Configured) {
  logger.warn('R2 is not configured: using local disk storage in ./.uploads (development only)');
}
