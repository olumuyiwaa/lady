/**
 * A customer's own GDPR rights, from the portal:
 *   - access / portability: everything we hold about them as one JSON file
 *   - erasure: the same anonymisation staff can run (customers.service), plus
 *     the saved card or SEPA mandate removed from Stripe.
 *
 * Invoices and the money side of bookings are kept (the Dutch tax
 * administration must be retained for 7 years); everything that identifies the
 * person is removed. The privacy policy says exactly this.
 */
const prisma = require('../../config/database');
const logger = require('../../config/logger');
const { audit } = require('../../utils/audit');
const customersService = require('../customers/customers.service');
const autoCharge = require('../bookings/autoCharge');
const { notifyCustomer } = require('../../lib/customerNotify');

const EXPORT_VERSION = 1;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function loadCustomer(businessId, customerId) {
  const customer = await prisma.customer.findFirst({ where: { id: customerId, businessId } });
  if (!customer) throw httpError(404, 'Customer not found');
  return customer;
}

const isB2b = (c) => !!(c.companyName && String(c.companyName).trim());
const isErased = (c) => c.firstName === customersService.REDACTED && !c.email;

/** Everything held about this customer, shaped for a person to read. */
async function exportMyData(businessId, customerId) {
  const customer = await loadCustomer(businessId, customerId);

  const [addresses, bookings, reviews, invoices, tickets, recurring, waitlist, giftCards, members] = await Promise.all([
    prisma.customerAddress.findMany({ where: { customerId }, orderBy: { isPrimary: 'desc' } }),
    prisma.booking.findMany({
      where: { businessId, customerId },
      orderBy: { scheduledStart: 'asc' },
      include: { service: { select: { name: true } } },
    }),
    prisma.review.findMany({ where: { businessId, customerId }, orderBy: { createdAt: 'asc' } }),
    prisma.invoice.findMany({ where: { businessId, customerId }, orderBy: { issuedAt: 'asc' } }),
    prisma.supportTicket.findMany({
      where: { businessId, customerId },
      orderBy: { createdAt: 'asc' },
      include: { messages: { where: { isInternal: false }, orderBy: { createdAt: 'asc' } } },
    }),
    prisma.recurringSchedule.findMany({
      where: { customerId },
      include: { service: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.waitlistEntry.findMany({ where: { businessId, customerId }, orderBy: { createdAt: 'asc' } }),
    prisma.giftCard.findMany({ where: { businessId, purchasedByCustomerId: customerId }, orderBy: { createdAt: 'asc' } }),
    prisma.companyMember.findMany({ where: { customerId }, orderBy: { createdAt: 'asc' } }),
  ]);

  // The booking chat: what the customer wrote and what was written back to them.
  const bookingIds = bookings.map((b) => b.id);
  const conversations = bookingIds.length
    ? await prisma.conversation.findMany({ where: { businessId, subjectType: 'BOOKING', subjectId: { in: bookingIds } }, select: { id: true, subjectId: true } })
    : [];
  const portalUser = await prisma.user.findUnique({ where: { email: `portal-${customerId}@portal.invalid` }, select: { id: true } });
  const chat = conversations.length
    ? await prisma.message.findMany({
        where: { conversationId: { in: conversations.map((c) => c.id) } },
        orderBy: { createdAt: 'asc' },
        select: { conversationId: true, senderUserId: true, body: true, createdAt: true },
      })
    : [];
  const bookingOfConversation = Object.fromEntries(conversations.map((c) => [c.id, c.subjectId]));

  const data = {
    exportVersion: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    about:
      'Everything we hold about you. Invoices are listed because we must keep them for 7 years; if you ask us to erase your data they stay, without your personal details.',
    profile: {
      firstName: customer.firstName,
      lastName: customer.lastName,
      email: customer.email,
      phone: customer.phone,
      language: customer.language,
      notes: customer.notes,
      referralCode: customer.referralCode,
      whatsappOptInAt: customer.whatsappOptInAt,
      whatsappOptOutAt: customer.whatsappOptOutAt,
      createdAt: customer.createdAt,
      company: isB2b(customer)
        ? {
            companyName: customer.companyName,
            kvkNumber: customer.kvkNumber,
            vatNumber: customer.vatNumber,
            billingEmail: customer.billingEmail,
            paymentTermsDays: customer.paymentTermsDays,
          }
        : null,
      savedPaymentMethod: autoCharge.hasSavedMethod(customer)
        ? { type: customer.paymentMethodType, brand: customer.paymentMethodBrand, last4: customer.paymentMethodLast4, since: customer.offSessionConsentAt }
        : null,
    },
    addresses: addresses.map((a) => ({
      label: a.label, line1: a.line1, line2: a.line2, city: a.city, postalCode: a.postalCode,
      isPrimary: a.isPrimary, accessCode: a.accessCode, keyLocation: a.keyLocation,
      parkingInstructions: a.parkingInstructions, petNotes: a.petNotes, specialInstructions: a.specialInstructions,
    })),
    bookings: bookings.map((b) => ({
      id: b.id,
      service: b.service?.name || null,
      status: b.status,
      start: b.scheduledStart,
      end: b.scheduledEnd,
      address: [b.addressLine1, b.addressLine2, b.postalCode, b.city].filter(Boolean).join(', '),
      accessCode: b.accessCode,
      keyLocation: b.keyLocation,
      parkingInstructions: b.parkingInstructions,
      petNotes: b.petNotes,
      specialInstructions: b.specialInstructions,
      answers: b.customAnswers,
      addOns: b.addOns,
      homeDetails: b.homeDetails,
      priceCents: b.quotedPriceCents,
      travelFeeCents: b.travelFeeCents,
      paymentStatus: b.paymentStatus,
      amountPaidCents: b.amountPaidCents,
      tipAmountCents: b.tipAmountCents,
      refundedAmountCents: b.refundedAmountCents,
      cancelReason: b.cancelReason,
      termsAcceptedAt: b.termsAcceptedAt,
      createdAt: b.createdAt,
    })),
    messages: chat.map((m) => ({
      bookingId: bookingOfConversation[m.conversationId],
      from: portalUser && m.senderUserId === portalUser.id ? 'you' : 'us',
      body: m.body,
      sentAt: m.createdAt,
    })),
    reviews: reviews.map((r) => ({ bookingId: r.bookingId, rating: r.rating, comment: r.comment, createdAt: r.createdAt })),
    complaintsAndRequests: tickets.map((t) => ({
      reference: t.id,
      kind: t.kind,
      category: t.category,
      subject: t.subject,
      description: t.description,
      status: t.status,
      createdAt: t.createdAt,
      resolvedAt: t.resolvedAt,
      replies: (t.messages || []).map((m) => ({ body: m.body, sentAt: m.createdAt })),
    })),
    invoices: invoices.map((i) => ({
      number: i.number, kind: i.kind, issuedAt: i.issuedAt, dueAt: i.dueAt, paidAt: i.paidAt,
      currency: i.currency, netCents: i.netCents, vatCents: i.vatCents, grossCents: i.grossCents,
      billedTo: i.customerSnapshot, lines: i.lines,
    })),
    recurringSchedules: recurring.map((r) => ({
      service: r.service?.name || null, frequency: r.frequency, dayOfWeek: r.dayOfWeek, startTime: r.startTime, status: r.status, nextRunDate: r.nextRunDate,
    })),
    waitlist: waitlist.map((w) => ({ name: w.contactName, email: w.contactEmail, phone: w.contactPhone, desiredStart: w.desiredStart, desiredEnd: w.desiredEnd, notes: w.notes, status: w.status, createdAt: w.createdAt })),
    giftCardsBought: giftCards.map((g) => ({ initialValueCents: g.initialValueCents, balanceCents: g.balanceCents, recipientName: g.recipientName, recipientEmail: g.recipientEmail, message: g.message, createdAt: g.createdAt })),
    companyMembers: members.map((m) => ({ firstName: m.firstName, lastName: m.lastName, email: m.email, phone: m.phone, role: m.role, isActive: m.isActive })),
  };

  await audit({ businessId, actorUserId: null, action: 'CUSTOMER_DATA_EXPORTED', entityType: 'Customer', entityId: customerId });
  return data;
}

/**
 * One email to the address we are about to forget, saying it is done. Uses the
 * details read before anonymising (they are gone afterwards), goes by email
 * only (the phone is being erased too) and never fails the erasure.
 */
async function sendErasureConfirmation(businessId, customer) {
  if (!customer.email) return;
  try {
    const business = await prisma.business.findUnique({ where: { id: businessId }, select: { name: true } });
    await notifyCustomer(
      { email: customer.email, language: customer.language },
      'accountErased',
      { name: customer.firstName, business: business?.name || '' },
      { phone: false }
    );
  } catch (e) {
    logger.error('could not send erasure confirmation', { customerId: customer.id, error: e.message });
  }
}

/**
 * Erases the signed-in customer. Refused while they still have visits coming
 * up (they cancel those first, like staff must) and for company accounts,
 * whose data is tied to invoices and members: those go through the office.
 */
async function eraseMyAccount(businessId, customerId) {
  const customer = await loadCustomer(businessId, customerId);
  if (isErased(customer)) return { erased: true, alreadyErased: true };
  if (isB2b(customer)) {
    throw httpError(403, 'Business accounts are erased through our office. Please contact us.');
  }

  const upcoming = await prisma.booking.count({
    where: {
      businessId,
      customerId,
      status: { notIn: ['CANCELLED', 'COMPLETED'] },
      scheduledStart: { gte: new Date() },
    },
  });
  if (upcoming > 0) {
    const err = httpError(422, 'You still have upcoming bookings. Cancel them first, then erase your account.');
    err.code = 'UPCOMING_BOOKINGS';
    err.upcoming = upcoming;
    throw err;
  }

  // The saved card or mandate goes first. If Stripe is unreachable the erasure
  // still goes ahead (the ids are dropped on our side regardless) and is logged.
  try {
    await autoCharge.removeSavedMethod(businessId, customerId);
  } catch (e) {
    logger.error('could not detach saved payment method during erasure', { customerId, error: e.message });
  }

  await customersService.anonymizeCustomer(businessId, customerId);
  await audit({ businessId, actorUserId: null, action: 'CUSTOMER_SELF_ERASED', entityType: 'Customer', entityId: customerId });
  await sendErasureConfirmation(businessId, customer);
  return { erased: true };
}

module.exports = { exportMyData, eraseMyAccount, EXPORT_VERSION };
