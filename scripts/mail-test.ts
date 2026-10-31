/**
 * Sends one test email with the current mail settings, so you can check delivery and the spam folder.
 * Usage: npm run mail:test -- someone@example.com
 */
import { deliverMail, mailProvider, renderEmail } from '../src/modules/notifications/mailer';
import { env } from '../src/config/env';
import { prisma } from '../src/core/db';

async function main() {
  const to = process.argv[2];
  if (!to) throw new Error('Usage: npm run mail:test -- someone@example.com');
  if (mailProvider === 'log')
    throw new Error('No mail provider configured: set the GMAIL_* (or SMTP_*) variables in .env');
  const { html, text } = await renderEmail({
    heading: 'Test email',
    lines: [
      `This is a test from the CIMES Expense Management system, sent with ${mailProvider.toUpperCase()} as ${env.MAIL_FROM}.`,
      'If you can read this, email is working.',
    ],
  });
  await deliverMail({ to, subject: 'CIMES test email', html, text });
  console.log(
    `Sent to ${to} via ${mailProvider}${mailProvider === 'smtp' ? ` (${env.SMTP_HOST}:${env.SMTP_PORT})` : ''}`,
  );
}

main()
  .catch((err: unknown) => {
    console.error('Failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
