/**
 * All scheduled jobs in one process: `npm run workers`.
 *   - recurring daemon: recurring visits, unpaid deposits, referral rewards
 *   - reminder daemon: booking reminders
 *   - retention sweep: anonymises long-inactive customers
 *   - slot precompute: warms the booking slot cache daily (only with REDIS_URL)
 *   - notification worker: sends queued email/SMS (only with NOTIFICATION_QUEUE=true)
 * Use this instead of three separate worker components.
 */
const cron = require('node-cron');
const logger = require('../config/logger');
const { sweepInactiveCustomers, retentionYears } = require('./retentionSweeper');

require('./recurringDaemon');
require('./reminderDaemon');

const schedule = process.env.RETENTION_CRON || '30 3 * * *';
logger.info(`Starting retention sweeper (${retentionYears()} years) with schedule: ${schedule}`);
cron.schedule(schedule, () => {
  sweepInactiveCustomers().catch((e) => logger.error('retention sweep failed', e));
});

// Daily at 02:00, and only when there is a Redis to warm.
if (process.env.REDIS_URL) {
  const { warmTomorrow } = require('./slotPrecompute');
  const slotSchedule = process.env.SLOT_PRECOMPUTE_CRON || '0 2 * * *';
  logger.info(`Starting slot precompute with schedule: ${slotSchedule}`);
  cron.schedule(slotSchedule, () => {
    warmTomorrow().catch((e) => logger.error('slot precompute failed', e));
  });
}

// Drains the queue. Without this running while NOTIFICATION_QUEUE=true,
// queued emails and SMS would never be sent.
if (process.env.NOTIFICATION_QUEUE === 'true') {
  require('./notificationWorker');
}
