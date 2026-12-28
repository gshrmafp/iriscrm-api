import { env } from './config/env';
import { createApp } from './app';
import { logger } from './core/logger/logger';
import { registerNotificationSubscribers } from './core/events/notificationSubscriber';
import { startJobs } from './jobs';
import { prisma } from './core/db/prisma';
import { closeRedis, redis } from './core/redis/client';

registerNotificationSubscribers();

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`IRIS backend listening on port ${env.PORT} (${env.NODE_ENV})`);
  logger.info(`Swagger docs: http://localhost:${env.PORT}/api-docs`);
  redis(); // connect early so the first requests can use it
  startJobs();
});

// systemd stop/restart sends SIGTERM: finish in-flight requests, then close
// Redis and the DB pool instead of dropping connections mid-request.
let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info(`${signal} received — shutting down`);
  const force = setTimeout(() => process.exit(0), 10_000);
  force.unref();
  server.close(async () => {
    await closeRedis().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
