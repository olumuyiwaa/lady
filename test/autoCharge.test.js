jest.mock('../src/config/database.js', () => ({
  booking: { updateMany: jest.fn(), update: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
  customer: { findFirst: jest.fn(), update: jest.fn() },
  business: { findUnique: jest.fn() },
  auditLog: { create: jest.fn() },
}));
jest.mock('../src/lib/stripeClient', () => ({
  chargeSavedPaymentMethod: jest.fn(),
  reusablePaymentMethodFromSession: jest.fn(),
  detachPaymentMethod: jest.fn(),
}));
jest.mock('../src/modules/transactions/transactions.service', () => ({ record: jest.fn() }));
jest.mock('../src/modules/bookings/bookings.service', () => ({ createPaymentLink: jest.fn().mockResolvedValue({ url: 'https://pay/x' }) }));
jest.mock('../src/modules/notifications/notifications.service', () => ({ sendCustomerPaymentLink: jest.fn() }));

const prisma = require('../src/config/database.js');
const stripe = require('../src/lib/stripeClient');
const notifications = require('../src/modules/notifications/notifications.service');
const bookingsService = require('../src/modules/bookings/bookings.service');
const auto = require('../src/modules/bookings/autoCharge');

const customer = { id: 'c1', stripeCustomerId: 'cus_1', defaultPaymentMethodId: 'pm_1', offSessionConsentAt: new Date() };
const business = { stripeChargesEnabled: true, stripeConnectedAccountId: 'direct', currency: 'eur' };
const booking = (over = {}) => ({
  id: 'b1', businessId: 'biz1', customerId: 'c1', autoChargeOnComplete: true, paymentStatus: 'UNPAID',
  quotedPriceCents: 10000, customer, business, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  prisma.booking.updateMany.mockResolvedValue({ count: 1 });
  prisma.booking.findUnique.mockResolvedValue({ id: 'b1', businessId: 'biz1', customerId: 'c1' });
  prisma.booking.findFirst.mockResolvedValue({ id: 'b1', businessId: 'biz1', paymentStatus: 'UNPAID', quotedPriceCents: 10000, customer });
});

describe('attemptAutoCharge', () => {
  test('skips without consent or a saved method, and never calls Stripe', async () => {
    expect((await auto.attemptAutoCharge(booking({ autoChargeOnComplete: false }))).reason).toBe('not_requested');
    expect((await auto.attemptAutoCharge(booking({ customer: { ...customer, offSessionConsentAt: null } }))).reason).toBe('no_saved_method');
    expect((await auto.attemptAutoCharge(booking({ paymentStatus: 'PAID' }))).reason).toBe('already_paid');
    expect(stripe.chargeSavedPaymentMethod).not.toHaveBeenCalled();
  });

  test('charges only what is still owed, with an idempotency key', async () => {
    stripe.chargeSavedPaymentMethod.mockResolvedValue({ paymentIntent: { id: 'pi_1', status: 'processing', metadata: {} }, requiresAction: false });
    const out = await auto.attemptAutoCharge(booking({ depositPaidAt: new Date(), depositRequiredCents: 2500 }));
    expect(out.outcome).toBe('processing');
    const args = stripe.chargeSavedPaymentMethod.mock.calls[0][0];
    expect(args.amountCents).toBe(7500);
    expect(args.idempotencyKey).toBe('autocharge:b1:7500');
  });

  test('a second attempt for the same booking is not made', async () => {
    prisma.booking.updateMany.mockResolvedValue({ count: 0 });
    expect((await auto.attemptAutoCharge(booking())).reason).toBe('already_attempted');
    expect(stripe.chargeSavedPaymentMethod).not.toHaveBeenCalled();
  });

  test('a card charge that succeeds marks the booking paid once', async () => {
    stripe.chargeSavedPaymentMethod.mockResolvedValue({
      paymentIntent: { id: 'pi_2', status: 'succeeded', amount_received: 10000, currency: 'eur', metadata: { bookingId: 'b1', businessId: 'biz1', purpose: 'auto_charge' } },
      requiresAction: false,
    });
    expect((await auto.attemptAutoCharge(booking())).outcome).toBe('succeeded');
    const paid = prisma.booking.updateMany.mock.calls.find(([a]) => a.data.paymentStatus === 'PAID');
    expect(paid[0].data.amountPaidCents).toEqual({ increment: 10000 });
    expect(notifications.sendCustomerPaymentLink).not.toHaveBeenCalled();
  });

  test('a declined card falls back to a payment link', async () => {
    stripe.chargeSavedPaymentMethod.mockRejectedValue(Object.assign(new Error('declined'), { code: 'card_declined' }));
    const out = await auto.attemptAutoCharge(booking());
    expect(out).toEqual({ outcome: 'fallback', reason: 'card_declined' });
    expect(prisma.booking.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { autoChargeStatus: 'FAILED' } });
    expect(bookingsService.createPaymentLink).toHaveBeenCalled();
    expect(notifications.sendCustomerPaymentLink).toHaveBeenCalled();
  });

  test('3-D Secure required falls back to a payment link', async () => {
    stripe.chargeSavedPaymentMethod.mockResolvedValue({ paymentIntent: { id: 'pi_3', status: 'requires_action' }, requiresAction: true });
    expect((await auto.attemptAutoCharge(booking())).reason).toBe('action_required');
    expect(notifications.sendCustomerPaymentLink).toHaveBeenCalled();
  });
});

describe('settle / fail', () => {
  const intent = { id: 'pi_9', amount_received: 5000, currency: 'eur', metadata: { bookingId: 'b1', businessId: 'biz1', purpose: 'auto_charge' } };

  test('settle ignores intents that are not automatic charges or belong to another business', async () => {
    expect(await auto.settleAutoCharge({ ...intent, metadata: { bookingId: 'b1', purpose: 'job_payment' } })).toBe(false);
    expect(await auto.settleAutoCharge({ ...intent, metadata: { ...intent.metadata, businessId: 'other' } })).toBe(false);
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  test('settling twice records the payment once', async () => {
    prisma.booking.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await auto.settleAutoCharge(intent)).toBe(true);
    expect(await auto.settleAutoCharge(intent)).toBe(false);
    expect(require('../src/modules/transactions/transactions.service').record).toHaveBeenCalledTimes(1);
  });

  test('a SEPA debit that fails later sends one payment link', async () => {
    prisma.booking.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await auto.failAutoCharge(intent)).toBe(true);
    expect(await auto.failAutoCharge(intent)).toBe(false);
    expect(notifications.sendCustomerPaymentLink).toHaveBeenCalledTimes(1);
  });
});

describe('saved method', () => {
  const session = { id: 'cs_1', metadata: { saveCard: '1', customerId: 'c1', bookingId: 'b1' } };

  test('is saved with consent time and display details only', async () => {
    prisma.customer.findFirst.mockResolvedValue({ id: 'c1', businessId: 'biz1' });
    stripe.reusablePaymentMethodFromSession.mockResolvedValue({ stripeCustomerId: 'cus_1', paymentMethodId: 'pm_1', type: 'sepa_debit', brand: 'sepa', last4: '3000' });
    expect(await auto.saveMethodFromSession(session, 'direct')).toBe(true);
    const data = prisma.customer.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ defaultPaymentMethodId: 'pm_1', paymentMethodType: 'sepa_debit', paymentMethodLast4: '3000' });
    expect(data.offSessionConsentAt).toBeInstanceOf(Date);
  });

  test('is ignored when the customer in metadata is not the booking customer', async () => {
    prisma.booking.findUnique.mockResolvedValue({ id: 'b1', businessId: 'biz1', customerId: 'someone-else' });
    expect(await auto.saveMethodFromSession(session, 'direct')).toBe(false);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  test('is ignored without the consent flag', async () => {
    expect(await auto.saveMethodFromSession({ ...session, metadata: { customerId: 'c1', bookingId: 'b1' } }, 'direct')).toBe(false);
  });

  test('removing it detaches at Stripe, clears the customer and stops auto-charging upcoming jobs', async () => {
    prisma.customer.findFirst.mockResolvedValue({ id: 'c1', defaultPaymentMethodId: 'pm_1' });
    prisma.business.findUnique.mockResolvedValue({ stripeConnectedAccountId: 'direct' });
    await auto.removeSavedMethod('biz1', 'c1');
    expect(stripe.detachPaymentMethod).toHaveBeenCalledWith('pm_1', 'direct');
    expect(prisma.customer.update.mock.calls[0][0].data.defaultPaymentMethodId).toBeNull();
    expect(prisma.booking.updateMany.mock.calls[0][0].data).toEqual({ autoChargeOnComplete: false });
  });

  test('describeSavedMethod exposes display details, never ids', () => {
    const d = auto.describeSavedMethod({ ...customer, paymentMethodType: 'card', paymentMethodBrand: 'visa', paymentMethodLast4: '4242' });
    expect(d).toMatchObject({ saved: true, brand: 'visa', last4: '4242' });
    expect(JSON.stringify(d)).not.toMatch(/pm_1|cus_1/);
  });
});
