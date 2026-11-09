import './config/env';
import { createApp } from './app';
import { env } from './config/env';
import { prisma } from './core/db';
import { logger } from './core/logger';
import { syncPermissions } from './core/permissions';
import { startKeepAlive } from './core/system/keep-alive';
import { registerEventHandlers, registerModules } from './bootstrap';

async function main(): Promise<void> {
  await prisma.$connect();
  await syncPermissions(prisma);
  registerModules();
  registerEventHandlers();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(`CIMES API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
  });
  const stopKeepAlive = env.NODE_ENV === 'test' ? undefined : startKeepAlive();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopKeepAlive?.();
    logger.info({ signal }, 'Shutting down');
    const force = setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, 10_000);
    force.unref();
    server.close(() => {
      prisma
        .$disconnect()
        .catch((err: unknown) => logger.error({ err }, 'Error disconnecting Prisma'))
        .finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error({ reason }, 'Unhandled promise rejection'));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'Failed to start');
  process.exit(1);
});
