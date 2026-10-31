import nodemailer from 'nodemailer';
import type Mail from 'nodemailer/lib/mailer';
import { env } from '../../config/env';

/**
 * Sends mail through the Gmail REST API over HTTPS (port 443) with an OAuth refresh token.
 * Used instead of SMTP on hosts that block outgoing mail ports (Render's free plan blocks 25/465/587).
 * Get the refresh token once with `npm run gmail:auth`.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

// Builds the raw MIME message only; nothing is sent by this transport.
const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });

let cached: { token: string; expiresAt: number } | null = null;

export function gmailApiConfigured(): boolean {
  return !!(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN);
}

async function accessToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID ?? '',
      client_secret: env.GMAIL_CLIENT_SECRET ?? '',
      refresh_token: env.GMAIL_REFRESH_TOKEN ?? '',
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.access_token) {
    // invalid_grant = refresh token revoked or expired (e.g. OAuth app left in "Testing"); run `npm run gmail:auth` again.
    throw new Error(
      `Gmail token refresh failed: ${body.error ?? res.status} ${body.error_description ?? ''}`.trim(),
    );
  }
  cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return cached.token;
}

export async function sendViaGmailApi(message: Mail.Options): Promise<void> {
  const built = await composer.sendMail(message);
  const raw = (built.message as Buffer).toString('base64url');
  const send = async (token: string) =>
    fetch(SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(20_000),
    });
  let res = await send(await accessToken());
  if (res.status === 401) {
    cached = null; // token revoked early: refresh once and retry
    res = await send(await accessToken());
  }
  if (!res.ok) throw new Error(`Gmail API send failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
}
