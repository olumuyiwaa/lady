/**
 * Charging a customer's saved payment method when their job is completed
 * ("off-session": the customer is not there to approve it).
 *
 * Rules that keep this safe:
 *  - Only with consent. The widget sends saveCard=true when the customer ticks
 *    "charge my card or bank account after the clean"; without it nothing is
 *    saved and nothing is charged. The consent time is stored on the customer.
 *  - Once. The attempt is claimed with an atomic update (autoChargeAttemptedAt)
 *    and the Stripe request carries an idempotency key, so completing a job
 *    twice, or two workers, can never charge twice.
 *  - Never worse than before. Anything that is not a clean success (card
 *    declined, 3-D Secure needed, SEPA debit rejected days later) falls back to
 *    the Checkout payment link the business already used.
 *  - SEPA Direct Debit is not instant: the intent is `processing` for a few days
 *    and the booking only turns PAID when payment_intent.succeeded arrives.
 */
const prisma = require('../../config/database');
const logger = require('../../config/logger');
const { audit } = require('../../utils/audit');
const { amountDueCents } = require('../../lib/paymentMath');
const stripeClient = require('../../lib/stripeClient');
const transactions = require('../transactions/transactions.service');
const txRows = require('../transactions/transactions.builders');

const SAVED_METHOD_FIELDS = {
  stripeCustomerId: null,
  defaultPaymentMethodId: null,
  offSessionConsentAt: null,
  paymentMethodType: null,
  paymentMethodBrand: null,
  paymentMethodLast4: null,
};

const hasSavedMethod = (c) => !!(c && c.stripeCustomerId && c.defaultPaymentMethodId && c.offSessionConsentAt);

/** What the portal shows about the saved method (never the ids). */
function describeSavedMethod(customer) {
  if (!hasSavedMethod(customer)) return { saved: false };
  return {
    saved: true,
    type: customer.paymentMethodType,
    brand: customer.paymentMethodBrand,
    last4: customer.paymentMethodLast4,
    since: customer.offSessionConsentAt,
  };
}

/**
 * Sends the customer a Checkout link for what is still owed. Used when the
 * automatic charge could not complete.
 */
async function sendFallbackPaymentLink(businessId, bookingId, actorUserId = null) {
  try {
    const bookingsService = require('./bookings.service');
    const notifications = require('../notifications/notifications.service');
    const booking = await prisma.booking.findFirst({ where: { id: bookingId, businessId }, include: { customer: true } });
    if (!booking || booking.paymentStatus === 'PAID' || amountDueCents(booking) <= 0) return null;
    const { url } = await bookingsService.createPaymentLink(businessId, bookingId, actorUserId);
    if (booking.customer) await notifications.sendCustomerPaymentLink(businessId, booking, booking.customer, url);
    return url;
  } catch (e) {
    logger.error('could not send the fallback payment link', { bookingId, error: e.message });
    return null;
  }
}

/**
 * Tries to charge the saved method for what is still owed on a completed job.
 * `booking` must include `customer` and `business`.
 * @returns {Promise<{ outcome: 'skipped'|'succeeded'|'processing'|'fallback', reason?: string }>}
 */
async function attemptAutoCharge(booking, actorUserId = null) {
  const { customer, business } = booking;
  if (!booking.autoChargeOnComplete) return { outcome: 'skipped', reason: 'not_requested' };
  if (!hasSavedMethod(customer)) return { outcome: 'skipped', reason: 'no_saved_method' };
  if (!business?.stripeChargesEnabled || !business?.stripeConnectedAccountId) return { outcome: 'skipped', reason: 'stripe_not_ready' };
  if (booking.paymentStatus === 'PAID') return { outcome: 'skipped', reason: 'already_paid' };
  const dueCents = amountDueCents(booking);
  if (dueCents < 50) return { outcome: 'skipped', reason: 'nothing_due' };

  // Claim the attempt. A second completion, or a retry, finds it taken.
  const claim = await prisma.booking.updateMany({
    where: { id: booking.id, autoChargeAttemptedAt: null, paymentStatus: { not: 'PAID' } },
    data: { autoChargeAttemptedAt: new Date(), autoChargeStatus: 'PROCESSING' },
  });
  if (claim.count === 0) return { outcome: 'skipped', reason: 'already_attempted' };

  let result;
  try {
    result = await stripeClient.chargeSavedPaymentMethod({
      connectedAccountId: business.stripeConnectedAccountId,
      stripeCustomerId: customer.stripeCustomerId,
      paymentMethodId: customer.defaultPaymentMethodId,
      amountCents: dueCents,
      currency: business.currency,
      bookingId: booking.id,
      businessId: booking.businessId,
      idempotencyKey: `autocharge:${booking.id}:${dueCents}`,
    });
  } catch (err) {
    logger.warn('automatic charge failed', { bookingId: booking.id, code: err.code, error: err.message });
    await prisma.booking.update({ where: { id: booking.id }, data: { autoChargeStatus: 'FAILED' } });
    await audit({ businessId: booking.businessId, actorUserId, action: 'BOOKING_AUTOCHARGE_FAILED', entityType: 'Booking', entityId: booking.id, metadata: { code: err.code || null, message: err.message } });
    await sendFallbackPaymentLink(booking.businessId, booking.id, actorUserId);
    return { outcome: 'fallback', reason: err.code || 'charge_failed' };
  }

  const intent = result.paymentIntent;
  if (intent?.id) await prisma.booking.update({ where: { id: booking.id }, data: { autoChargeIntentId: intent.id } });

  if (result.requiresAction || !intent || ['requires_action', 'requires_payment_method'].includes(intent.status)) {
    await prisma.booking.update({ where: { id: booking.id }, data: { autoChargeStatus: 'ACTION_REQUIRED' } });
    await audit({ businessId: booking.businessId, actorUserId, action: 'BOOKING_AUTOCHARGE_ACTION_REQUIRED', entityType: 'Booking', entityId: booking.id, metadata: { intentId: intent?.id || null } });
    await sendFallbackPaymentLink(booking.businessId, booking.id, actorUserId);
    return { outcome: 'fallback', reason: 'action_required' };
  }

  if (intent.status === 'succeeded') {
    await settleAutoCharge(intent);
    return { outcome: 'succeeded' };
  }
  // 'processing': SEPA Direct Debit. The webhook finishes it.
  await audit({ businessId: booking.businessId, actorUserId, action: 'BOOKING_AUTOCHARGE_PROCESSING', entityType: 'Booking', entityId: booking.id, metadata: { intentId: intent.id } });
  return { outcome: 'processing' };
}

/** A charge made by attemptAutoCharge went through: mark the booking paid, once. */
async function settleAutoCharge(intent) {
  const bookingId = intent?.metadata?.bookingId;
  if (!bookingId || intent.metadata.purpose !== 'auto_charge') return false;
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return false;
  // The intent must belong to this booking's own business, not just claim to by metadata.
  if (intent.metadata.businessId && intent.metadata.businessId !== booking.businessId) return false;

  const paid = intent.amount_received ?? intent.amount ?? 0;
  const applied = await prisma.booking.updateMany({
    where: { id: bookingId, paymentStatus: { not: 'PAID' }, autoChargeStatus: { not: 'SUCCEEDED' } },
    data: {
      paymentStatus: 'PAID',
      autoChargeStatus: 'SUCCEEDED',
      autoChargeIntentId: intent.id,
      stripePaymentIntentId: intent.id,
      amountPaidCents: { increment: paid },
      paymentNote: `auto_charge:${intent.id};paid_at:${new Date().toISOString()}`,
    },
  });
  if (applied.count === 0) return false; // already settled by the other path

  await audit({ businessId: booking.businessId, actorUserId: null, action: 'BOOKING_PAYMENT_RECEIVED', entityType: 'Booking', entityId: bookingId, metadata: { paymentIntentId: intent.id, amount: paid, currency: intent.currency, autoCharge: true } });
  await transactions.record(txRows.jobPaymentStripe({ booking, sessionId: `pi:${intent.id}`, paymentIntentId: intent.id, amountCents: paid, currency: intent.currency }));
  return true;
}

/** A charge failed after the fact (a SEPA debit rejected days later): fall back to the payment link, once. */
async function failAutoCharge(intent) {
  const bookingId = intent?.metadata?.bookingId;
  if (!bookingId || intent.metadata.purpose !== 'auto_charge') return false;
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return false;
  const moved = await prisma.booking.updateMany({
    where: { id: bookingId, paymentStatus: { not: 'PAID' }, autoChargeStatus: { in: ['PROCESSING', 'ACTION_REQUIRED'] } },
    data: { autoChargeStatus: 'FAILED' },
  });
  if (moved.count === 0) return false; // already handled
  await audit({ businessId: booking.businessId, actorUserId: null, action: 'BOOKING_AUTOCHARGE_FAILED', entityType: 'Booking', entityId: bookingId, metadata: { paymentIntentId: intent.id, message: intent.last_payment_error?.message || null } });
  await sendFallbackPaymentLink(booking.businessId, bookingId);
  return true;
}

/**
 * Checkout finished and the customer had agreed to save their method: remember
 * it on the customer (display details only; the real card number never touches
 * this system). Called from the Stripe webhook.
 */
async function saveMethodFromSession(session, accountId) {
  const meta = session.metadata || {};
  if (meta.saveCard !== '1' || !meta.customerId || !meta.bookingId) return false;
  const booking = await prisma.booking.findUnique({ where: { id: meta.bookingId } });
  // The customer named in metadata must be the booking's customer, in that business.
  if (!booking || booking.customerId !== meta.customerId) return false;
  const customer = await prisma.customer.findFirst({ where: { id: meta.customerId, businessId: booking.businessId } });
  if (!customer) return false;

  const method = await stripeClient.reusablePaymentMethodFromSession(session, accountId);
  if (!method) {
    logger.warn('checkout finished but no reusable payment method was found', { sessionId: session.id });
    return false;
  }
  if (customer.defaultPaymentMethodId && customer.defaultPaymentMethodId !== method.paymentMethodId) {
    await stripeClient.detachPaymentMethod(customer.defaultPaymentMethodId, accountId);
  }
  await prisma.customer.update({
    where: { id: customer.id },
    data: {
      stripeCustomerId: method.stripeCustomerId,
      defaultPaymentMethodId: method.paymentMethodId,
      offSessionConsentAt: new Date(),
      paymentMethodType: method.type,
      paymentMethodBrand: method.brand,
      paymentMethodLast4: method.last4,
    },
  });
  await audit({ businessId: booking.businessId, actorUserId: null, action: 'CUSTOMER_PAYMENT_METHOD_SAVED', entityType: 'Customer', entityId: customer.id, metadata: { type: method.type, last4: method.last4 } });
  return true;
}

/**
 * The customer withdraws consent: detach the method, forget it, and stop
 * automatic charging on their upcoming bookings (they get a payment link
 * instead, as before).
 */
async function removeSavedMethod(businessId, customerId) {
  const customer = await prisma.customer.findFirst({ where: { id: customerId, businessId } });
  if (!customer) {
    const err = new Error('Customer not found');
    err.status = 404;
    throw err;
  }
  if (customer.defaultPaymentMethodId) {
    const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { stripeConnectedAccountId: true } });
    await stripeClient.detachPaymentMethod(customer.defaultPaymentMethodId, biz?.stripeConnectedAccountId);
  }
  await prisma.customer.update({ where: { id: customerId }, data: { ...SAVED_METHOD_FIELDS } });
  await prisma.booking.updateMany({
    where: { businessId, customerId, autoChargeOnComplete: true, autoChargeAttemptedAt: null, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
    data: { autoChargeOnComplete: false },
  });
  await audit({ businessId, actorUserId: null, action: 'CUSTOMER_PAYMENT_METHOD_REMOVED', entityType: 'Customer', entityId: customerId });
  return { saved: false };
}

module.exports = { attemptAutoCharge, settleAutoCharge, failAutoCharge, saveMethodFromSession, removeSavedMethod, describeSavedMethod, hasSavedMethod, sendFallbackPaymentLink };
