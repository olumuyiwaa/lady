const prisma = require('../config/database');
const logger = require('../config/logger');
const customersService = require('../modules/customers/customers.service');
const autoCharge = require('../modules/bookings/autoCharge');
const { audit } = require('../utils/audit');

/**
 * Storage limitation (GDPR art. 5): customers we have not served for
 * CUSTOMER_RETENTION_YEARS (default 7, the Dutch tax retention period, so no
 * record we must keep is lost) are anonymised the same way as an erasure
 * request. Their invoices and bookings stay, without personal details.
 *
 * 0 turns it off. Company accounts and anyone with an upcoming visit are left
 * alone. Runs once a day when started as a daemon.
 */
const BATCH = 200;

function retentionYears(env = process.env) {
  const raw = env.CUSTOMER_RETENTION_YEARS;
  if (raw === undefined || raw === '') return 7;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}

function cutoffFor(now, years) {
  const d = new Date(now.getTime());
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d;
}

async function sweepInactiveCustomers({ now = new Date(), years = retentionYears() } = {}) {
  const stats = { scanned: 0, anonymised: 0, errors: 0, enabled: years > 0 };
  if (!(years > 0)) return stats;
  const cutoff = cutoffFor(now, years);

  const stale = await prisma.customer.findMany({
    where: {
      createdAt: { lt: cutoff },
      companyName: null,
      NOT: { firstName: customersService.REDACTED },
      // No visit on or after the cutoff, and nothing booked for the future.
      bookings: { none: { scheduledStart: { gte: cutoff } } },
    },
    select: { id: true, businessId: true },
    orderBy: { createdAt: 'asc' },
    take: BATCH,
  });
  stats.scanned = stale.length;

  for (const c of stale) {
    try {
      try {
        await autoCharge.removeSavedMethod(c.businessId, c.id);
      } catch (e) {
        logger.warn('retention: could not detach saved payment method', { customerId: c.id, error: e.message });
      }
      await customersService.anonymizeCustomer(c.businessId, c.id);
      await audit({ businessId: c.businessId, actorUserId: null, action: 'CUSTOMER_RETENTION_ANONYMIZED', entityType: 'Customer', entityId: c.id, metadata: { years } });
      stats.anonymised += 1;
    } catch (e) {
      stats.errors += 1;
      logger.error('retention sweeper failed for customer', { customerId: c.id, error: e.message });
    }
  }
  if (stats.scanned) logger.info('retention sweeper finished', stats);
  return stats;
}

if (require.main === module) {
  const cron = require('node-cron');
  const schedule = process.env.RETENTION_CRON || '30 3 * * *';
  logger.info(`Starting retention sweeper (${retentionYears()} years) with schedule: ${schedule}`);
  cron.schedule(schedule, () => {
    sweepInactiveCustomers().catch((e) => logger.error('retention sweep failed', e));
  });
}

module.exports = { sweepInactiveCustomers, retentionYears, cutoffFor };
