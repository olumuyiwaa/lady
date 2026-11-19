/**
 * Monthly invoice for a business account (factuur).
 *
 * A company on account is billed once a month for the visits that were done,
 * instead of one invoice per visit. This is a real invoice, not a statement: it
 * takes the next number from the same gapless per-business sequence, carries the
 * supplier's and the company's KvK and BTW-id, one line per visit (plus a
 * travel line where a fee applied), VAT per rate, the due date from the
 * company's payment terms and the supplier's IBAN. Supplier and customer are
 * snapshotted so later edits never change an issued invoice.
 *
 * Rules:
 *  - Only a month that has ended can be invoiced, so the invoice never changes
 *    afterwards.
 *  - One in-force monthly invoice per company and month (unique in the database);
 *    issuing again returns the same invoice. A fully credited invoice (see
 *    creditNotes.service.js) is no longer in force, so the month can be invoiced again.
 *  - A visit is billed once: it must be COMPLETED, unpaid, priced, and have no
 *    invoice of its own and not be on another monthly invoice. Visits that are
 *    paid, partly paid or refunded are left off and reported as `skipped`, so
 *    nothing is billed twice or against money already received.
 *  - Corrections are made with a credit note, never by editing the invoice.
 */
const prisma = require('../../config/database');
const { audit } = require('../../utils/audit');
const { vatRateFor, splitGross } = require('../../lib/vat');
const b2b = require('../../lib/b2bAccount');
const { formatNumber, buildLines } = require('./invoices.service');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_VISITS = 1000;

const dateLabel = (d, timeZone) => new Intl.DateTimeFormat('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone }).format(new Date(d));
const addressLabel = (b) => [b.addressLine1, [b.postalCode, b.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');

/** Why a visit in the month cannot go on the invoice, or null when it can. */
function skipReason(b) {
  if (b.invoice) return 'HAS_OWN_INVOICE';
  if (b.monthlyInvoiceId) return 'ALREADY_ON_MONTHLY_INVOICE';
  if (b.status !== 'COMPLETED') return 'NOT_COMPLETED';
  if (!(b.quotedPriceCents > 0)) return 'NO_PRICE';
  if (b.paymentStatus !== 'UNPAID') return 'PAYMENT_ALREADY_RECORDED';
  return null;
}

async function loadAccount(businessId, customerId) {
  const customer = await prisma.customer.findFirst({ where: { id: customerId, businessId } });
  if (!customer) throw httpError(404, 'Customer not found');
  if (!b2b.isBusinessAccount(customer)) throw httpError(422, 'Monthly invoices are only for business accounts');
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business) throw httpError(404, 'Business not found');
  return { customer, business, timeZone: business.timezone || 'Europe/Amsterdam' };
}

function monthOrThrow(month, timeZone, now) {
  if (typeof month !== 'string' || !MONTH_RE.test(month)) throw httpError(422, 'month must be YYYY-MM');
  const range = b2b.monthRange(month, timeZone, now);
  return range;
}

async function findMonthBookings(businessId, customerId, range) {
  return prisma.booking.findMany({
    where: {
      businessId,
      customerId,
      status: { not: 'CANCELLED' },
      scheduledStart: { gte: range.from, lt: range.to },
    },
    include: { service: true, customer: true, invoice: { select: { id: true } } },
    orderBy: { scheduledStart: 'asc' },
    take: MAX_VISITS + 1,
  });
}

/**
 * What issuing would bill, without issuing: eligible visits, the total and what is left off and why.
 */
async function previewMonthly(businessId, customerId, month, now = new Date()) {
  const { customer, business, timeZone } = await loadAccount(businessId, customerId);
  const range = monthOrThrow(month, timeZone, now);
  const [existing, all] = await Promise.all([
    prisma.invoice.findFirst({ where: { businessId, customerId, periodKey: range.month } }),
    findMonthBookings(businessId, customerId, range),
  ]);
  const eligible = [];
  const skipped = [];
  for (const b of all) {
    const reason = skipReason(b);
    if (reason) skipped.push({ bookingId: b.id, reason, date: b.scheduledStart, address: addressLabel(b) });
    else eligible.push(b);
  }
  return {
    month: range.month,
    companyName: customer.companyName,
    billingEmail: customer.billingEmail || customer.email || null,
    monthEnded: range.to.getTime() <= now.getTime(),
    taxIdentifiersSet: !!(business.kvkNumber && business.vatNumber),
    existingInvoiceId: existing ? existing.id : null,
    visits: eligible.length,
    grossCents: eligible.reduce((a, b) => a + b.quotedPriceCents, 0),
    skipped,
  };
}

/** Pure: invoice lines and totals for the visits. Totals are the sum of the lines, so they always agree. */
function buildMonthlyLines(bookings, business, timeZone) {
  const lines = [];
  for (const b of bookings) {
    const rate = vatRateFor(b.service, business, b.customer);
    const totals = splitGross(b.quotedPriceCents, rate);
    const own = buildLines(b, rate, totals);
    own.forEach((l, i) => {
      lines.push({
        ...l,
        // Date and place on the first line of a visit so the customer can match it to their branch.
        description: i === 0 ? `${dateLabel(b.scheduledStart, timeZone)} · ${addressLabel(b)} · ${l.description}` : l.description,
        bookingId: b.id,
      });
    });
  }
  const sum = (k) => lines.reduce((a, l) => a + l[k], 0);
  // The header rate is the one carrying most of the money; VAT per rate is on the lines.
  const byRate = new Map();
  for (const l of lines) byRate.set(l.vatRateBps, (byRate.get(l.vatRateBps) || 0) + l.grossCents);
  const vatRateBps = [...byRate.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { lines, netCents: sum('netCents'), vatCents: sum('vatCents'), grossCents: sum('grossCents'), vatRateBps };
}

async function issueMonthly(businessId, customerId, month, actorUserId, now = new Date()) {
  const { customer, business, timeZone } = await loadAccount(businessId, customerId);
  const range = monthOrThrow(month, timeZone, now);

  const existing = await prisma.invoice.findFirst({ where: { businessId, customerId, periodKey: range.month } });
  if (existing) return existing; // idempotent

  if (range.to.getTime() > now.getTime()) throw httpError(422, 'This month has not ended yet. Invoice it once it is over.');
  if (!business.kvkNumber || !business.vatNumber) {
    throw httpError(422, 'Add your KvK number and BTW-id in your business settings before issuing invoices.');
  }

  const all = await findMonthBookings(businessId, customerId, range);
  if (all.length > MAX_VISITS) throw httpError(422, `More than ${MAX_VISITS} visits in one month: split the invoice by hand`);
  const bookings = all.filter((b) => !skipReason(b));
  if (bookings.length === 0) throw httpError(422, 'Nothing to invoice: no completed, unpaid visits without an invoice in this month');

  const totals = buildMonthlyLines(bookings, business, timeZone);

  const [address, homeAddress] = await Promise.all([
    prisma.businessAddress.findFirst({ where: { businessId }, orderBy: { createdAt: 'asc' } }),
    prisma.customerAddress.findFirst({ where: { customerId }, orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }] }),
  ]);
  const supplier = {
    name: business.legalName || business.name,
    tradeName: business.legalName && business.legalName !== business.name ? business.name : null,
    kvkNumber: business.kvkNumber,
    vatNumber: business.vatNumber,
    iban: business.invoiceIban || null,
    address: address
      ? { line1: address.line1, line2: address.line2 || null, postalCode: address.postalCode, city: address.city, country: address.country }
      : null,
  };
  // The company's registered/billing address if it has one, else where it was first served.
  const first = bookings[0];
  const billTo = homeAddress
    ? { line1: homeAddress.line1, line2: homeAddress.line2 || null, postalCode: homeAddress.postalCode || null, city: homeAddress.city }
    : { line1: first.addressLine1, line2: first.addressLine2 || null, postalCode: first.postalCode || null, city: first.city };
  const customerSnapshot = {
    name: b2b.invoiceName(customer),
    attn: [customer.firstName, customer.lastName].filter(Boolean).join(' ') || null,
    kvkNumber: customer.kvkNumber || null,
    vatNumber: customer.vatNumber || null,
    email: customer.billingEmail || customer.email || null,
    address: billTo,
  };

  const issuedAt = now;
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      const counter = await tx.invoiceCounter.upsert({
        where: { businessId },
        create: { businessId, lastSequence: 1 },
        update: { lastSequence: { increment: 1 } },
      });
      const inv = await tx.invoice.create({
        data: {
          businessId,
          bookingId: null,
          customerId,
          kind: 'MONTHLY',
          periodMonth: range.month,
          periodKey: range.month,
          sequence: counter.lastSequence,
          number: formatNumber(issuedAt, counter.lastSequence, timeZone),
          currency: business.currency || 'eur',
          vatRateBps: totals.vatRateBps,
          netCents: totals.netCents,
          vatCents: totals.vatCents,
          grossCents: totals.grossCents,
          supplier,
          customerSnapshot,
          lines: totals.lines,
          issuedAt,
          dueAt: b2b.dueDateFor(customer, issuedAt),
          paidAt: null,
        },
      });
      // Claim the visits. If any was invoiced meanwhile, roll everything back (sequence number included).
      const claimed = await tx.booking.updateMany({
        where: { id: { in: bookings.map((b) => b.id) }, monthlyInvoiceId: null, invoice: { is: null } },
        data: { monthlyInvoiceId: inv.id },
      });
      if (claimed.count !== bookings.length) throw httpError(409, 'A visit was invoiced while this invoice was being made. Try again.');
      return inv;
    });
  } catch (err) {
    if (err.code === 'P2002') {
      const winner = await prisma.invoice.findFirst({ where: { businessId, customerId, periodKey: range.month } });
      if (winner) return winner;
    }
    throw err;
  }

  await audit({
    businessId,
    actorUserId,
    action: 'INVOICE_ISSUED',
    entityType: 'Invoice',
    entityId: created.id,
    metadata: { kind: 'MONTHLY', customerId, month: range.month, visits: bookings.length, number: created.number, grossCents: created.grossCents },
  });
  return created;
}

const LIST_FIELDS = { id: true, number: true, kind: true, periodMonth: true, creditsNumber: true, creditReason: true, creditedCents: true, creditedLines: true, issuedAt: true, dueAt: true, paidAt: true, netCents: true, vatCents: true, grossCents: true, currency: true, emailedAt: true, emailedTo: true };

/** A company's monthly invoices and the credit notes against its invoices, newest first. */
async function listMonthly(businessId, customerId, { limit = 36 } = {}) {
  return prisma.invoice.findMany({
    where: { businessId, customerId, kind: { in: ['MONTHLY', 'CREDIT_NOTE'] } },
    select: LIST_FIELDS,
    orderBy: { sequence: 'desc' },
    take: Math.min(Math.max(Number(limit) || 36, 1), 120),
  });
}

/** One invoice of this company (any kind), or 404. Used by the portal and the manager view. */
async function getForCustomer(businessId, customerId, invoiceId) {
  const inv = await prisma.invoice.findFirst({ where: { id: invoiceId, businessId, customerId } });
  if (!inv) throw httpError(404, 'Invoice not found');
  return inv;
}

/** Records that an invoice was paid (bank transfer). Idempotent: the first date stays. */
async function markPaid(businessId, customerId, invoiceId, actorUserId, paidAt = new Date()) {
  const inv = await getForCustomer(businessId, customerId, invoiceId);
  if (inv.kind === 'CREDIT_NOTE') throw httpError(422, 'A credit note is not paid; it reduces what is owed');
  if (inv.paidAt) return inv;
  const when = paidAt instanceof Date && !Number.isNaN(paidAt.getTime()) ? paidAt : new Date();
  const updated = await prisma.invoice.update({ where: { id: inv.id }, data: { paidAt: when } });
  await audit({
    businessId,
    actorUserId,
    action: 'INVOICE_MARKED_PAID',
    entityType: 'Invoice',
    entityId: inv.id,
    metadata: { number: inv.number, grossCents: inv.grossCents },
  });
  return updated;
}

module.exports = { previewMonthly, issueMonthly, listMonthly, getForCustomer, markPaid, buildMonthlyLines, skipReason };
