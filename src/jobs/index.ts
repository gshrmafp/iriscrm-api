import cron from 'node-cron';
import { env } from '../config/env';
import { logger } from '../core/logger/logger';
import { closeOutOpenDays, finalizeDays, purgeOldSelfies, sendPunchOutReminders } from './attendance';

let started = false;

function run(name: string, job: () => Promise<unknown>) {
  return async () => {
    const startedAt = Date.now();
    try {
      const result = await job();
      logger.info({ job: name, result, ms: Date.now() - startedAt }, `job ${name} done`);
    } catch (err) {
      logger.error({ err, job: name }, `job ${name} failed`);
    }
  };
}

// In-process scheduler (single API instance). Each job is idempotent, so a
// second instance or a manual re-run can't double-apply anything.
export function startJobs() {
  if (started || env.NODE_ENV === 'test' || !env.JOBS_ENABLED) return;
  started = true;
  const opts = { timezone: env.HR_TIMEZONE, noOverlap: true };
  cron.schedule('*/15 * * * *', run('attendance-close-out', () => closeOutOpenDays()), { ...opts, name: 'attendance-close-out' });
  cron.schedule('*/5 * * * *', run('attendance-punch-out-reminder', () => sendPunchOutReminders()), { ...opts, name: 'attendance-punch-out-reminder' });
  cron.schedule('30 0 * * *', run('attendance-finalize-days', () => finalizeDays()), { ...opts, name: 'attendance-finalize-days' });
  cron.schedule('0 3 * * *', run('attendance-purge-selfies', () => purgeOldSelfies()), { ...opts, name: 'attendance-purge-selfies' });
  logger.info('background jobs scheduled');
}
