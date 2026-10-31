import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { env } from '../../config/env';
import { logger } from '../../core/logger';
import { getCompany } from '../settings';
import { gmailApiConfigured, sendViaGmailApi } from './gmailApi';

export interface MailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
}

/** Gmail API (HTTPS) wins when configured, then SMTP (e.g. Gmail + App Password), then Resend. */
const gmailApi = gmailApiConfigured();
const smtp =
  !gmailApi && env.SMTP_USER && env.SMTP_PASS
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_PORT === 465, // 465 = TLS from the start; 587 = STARTTLS
        auth: { user: env.SMTP_USER, pass: env.SMTP_PASS.replace(/\s+/g, '') }, // Google shows app passwords with spaces
        pool: true,
        maxConnections: 2,
      })
    : null;
const resend = !smtp && env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

export const mailProvider: 'gmail-api' | 'smtp' | 'resend' | 'log' = gmailApi
  ? 'gmail-api'
  : smtp
    ? 'smtp'
    : resend
      ? 'resend'
      : 'log';

/** Sends one email, throwing on failure. Used by sendMail and the mail:test script. */
export async function deliverMail(msg: MailMessage): Promise<void> {
  const replyTo = env.MAIL_REPLY_TO;
  if (gmailApi) {
    await sendViaGmailApi({
      from: env.MAIL_FROM,
      to: msg.to,
      subject: msg.subject,
      html: msg.html,
      ...(msg.text ? { text: msg.text } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
    return;
  }
  if (smtp) {
    await smtp.sendMail({
      from: env.MAIL_FROM,
      to: msg.to,
      subject: msg.subject,
      html: msg.html,
      ...(msg.text ? { text: msg.text } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
    return;
  }
  if (resend) {
    const { error } = await resend.emails.send({
      from: env.MAIL_FROM,
      to: msg.to,
      subject: msg.subject,
      html: msg.html,
      ...(msg.text ? { text: msg.text } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
    if (error) throw new Error(`Resend rejected email: ${error.message}`);
    return;
  }
  logger.info(
    { to: msg.to, subject: msg.subject, text: msg.text },
    '[mail:dev] email not sent (no SMTP or Resend configured)',
  );
}

/** Sends an email via SMTP or Resend. Without either (dev), logs the message instead. Never throws. */
export async function sendMail(msg: MailMessage): Promise<void> {
  try {
    await deliverMail(msg);
  } catch (err) {
    logger.error({ err, subject: msg.subject, provider: mailProvider }, 'Failed to send email');
  }
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

/** Simple branded HTML email (company name/logo from settings) with an optional call-to-action link. */
export async function renderEmail(opts: {
  heading: string;
  lines: string[];
  cta?: { label: string; url: string };
}): Promise<{ html: string; text: string }> {
  const company = await getCompany();
  const logo = company.logoUrl
    ? `<img src="${escapeHtml(company.logoUrl)}" alt="${escapeHtml(company.name)}" style="height:40px" />`
    : `<strong style="font-size:18px;color:#0b3b66">${escapeHtml(company.name)}</strong>`;
  const body = opts.lines.map((l) => `<p style="margin:0 0 12px">${escapeHtml(l)}</p>`).join('');
  const cta = opts.cta
    ? `<p style="margin:24px 0"><a href="${escapeHtml(opts.cta.url)}" style="background:#0b3b66;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">${escapeHtml(opts.cta.label)}</a></p>
       <p style="font-size:12px;color:#666">Or open: ${escapeHtml(opts.cta.url)}</p>`
    : '';
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f4f6f8;padding:24px;color:#1a1a1a">
<table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:24px">
<tr><td>${logo}<h2 style="margin:20px 0 12px;font-size:20px">${escapeHtml(opts.heading)}</h2>${body}${cta}
<hr style="border:none;border-top:1px solid #eee;margin:24px 0"/><p style="font-size:12px;color:#888">${escapeHtml(company.name)} · Expense Management System</p></td></tr></table></body></html>`;
  const text = [
    opts.heading,
    '',
    ...opts.lines,
    ...(opts.cta ? ['', `${opts.cta.label}: ${opts.cta.url}`] : []),
  ].join('\n');
  return { html, text };
}
