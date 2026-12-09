/**
 * All scheduled jobs in one process: `npm run workers`.
 *   - recurring daemon: recurring visits, unpaid deposits, referral rewards
 *   - reminder daemon: booking reminders
 *   - retention sweep: anonymises long-inactive customers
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
