/**
 * CI only: gives the bootstrapped business one active cleaner who works every
 * day, so the smoke test has capacity to offer slots and take a booking.
 * Idempotent. Run after `npm run seed`:  node scripts/ciSeedCleaner.js
 */
const bcrypt = require('bcryptjs');
const prisma = require('../src/config/database');

(async () => {
  const business = await prisma.business.findFirst({ orderBy: { createdAt: 'asc' } });
  if (!business) throw new Error('No business found: run `npm run seed` first');
  const email = 'ci-cleaner@example.com';
  const user =
    (await prisma.user.findUnique({ where: { email } })) ||
    (await prisma.user.create({
      data: { email, passwordHash: await bcrypt.hash('ci-only-password-123', 4), firstName: 'CI', lastName: 'Cleaner', isEmailVerified: true },
    }));
  const areas = await prisma.serviceArea.findMany({ where: { businessId: business.id }, select: { id: true } });
  const profile =
    (await prisma.cleanerProfile.findUnique({ where: { businessId_userId: { businessId: business.id, userId: user.id } } })) ||
    (await prisma.cleanerProfile.create({
      data: { businessId: business.id, userId: user.id, status: 'ACTIVE', hireDate: new Date(), serviceAreaIds: areas.map((a) => a.id) },
    }));
  if ((await prisma.cleanerAvailability.count({ where: { cleanerId: profile.id } })) === 0) {
    await prisma.cleanerAvailability.createMany({
      data: Array.from({ length: 7 }, (_, dayOfWeek) => ({ cleanerId: profile.id, dayOfWeek, startTime: '06:00', endTime: '22:00' })),
    });
  }
  console.log('CI cleaner ready:', profile.id);
  await prisma.$disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
