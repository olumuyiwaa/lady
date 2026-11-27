/**
 * Credit notes (creditnota).
 *
 * An issued invoice is never edited. A mistake (wrong price, a visit that did not
 * happen, a complaint settled with a refund) is corrected with a credit note: its own
 * number from the same gapless sequence, a reference to the invoice it corrects, the
 * reason, and negative lines with the same VAT rates, so the VAT already declared is
 * reversed exactly.
 *
 * Rules:
 *  - Credit the whole invoice, or chosen lines. A line can be credited once. The travel
 *    line of a visit always goes with that visit's service line.
 *  - A credit note cannot be credited.
 *  - The invoice only gets a tally (creditedLines, creditedCents); what is still owed
 *    is grossCents - creditedCents. The tally is claimed with a conditional update, so
 *    two staff members cannot credit the same line twice.
 *  - Visits on a credited monthly invoice are released, so a wrongly billed visit can be
 *    invoiced again on its own invoice. When the whole monthly invoice is credited, its
 *    month is free to be invoiced again.
 *  - If the invoice was already paid, the customer is owed money back. That refund is
 *    done outside the invoice system; the result says `originalPaid`.
 */
const prisma = require('../../config/database');
const { audit } = require('../../utils/audit');
const { formatNumber } = require('./invoices.service');
const { owedCents } = require('../../lib/invoiceOwed');
const logger = require('../../config/logger');
const { createRefund } = require('../../lib/stripeClient');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Indexes to credit: the chosen ones (validated), or everything still uncredited. Visits stay whole. */
function selectLines(lines, credited, lineIndexes) {
  const done = new Set(credited || []);
  const remaining = lines.map((_, i) => i).filter((i) => !done.has(i));
  if (remaining.length === 0) throw httpError(422, 'This invoice is already fully credited');

  let chosen;
  if (lineIndexes == null) {
    chosen = remaining;
  } else {
    if (!Array.isArray(lineIndexes) || lineIndexes.length === 0) throw httpError(422, 'Choose at least one line to credit');
    chosen = [...new Set(lineIndexes.map(Number))];
    for (const i of chosen) {
      if (!Number.isInteger(i) || i < 0 || i >= lines.length) throw httpError(422, 'Unknown invoice line');
      if (done.has(i)) throw httpError(422, 'A line you chose is already credited');
    }
  }
  // A visit's travel line belongs with its service line: credit them together.
  const bookings = new Set(chosen.map((i) => lines[i].bookingId).filter(Boolean));
  if (bookings.size) {
    for (const i of remaining) if (lines[i].bookingId && bookings.has(lines[i].bookingId) && !chosen.includes(i)) chosen.push(i);
  }
  return chosen.sort((a, b) => a - b);
}

/** Pure: the negative lines and totals for the chosen lines. */
function buildCreditLines(lines, chosen) {
  const credit = chosen.map((i) => {
    const l = lines[i];
    return {
      ...l,
      netCents: -Math.abs(l.netCents),
      vatCents: -Math.abs(l.vatCents),
      grossCents: -Math.abs(l.grossCents),
      creditsLineIndex: i,
    };
  });
  const sum = (k) => credit.reduce((a, l) => a + l[k], 0);
  const byRate = new Map();
  for (const l of credit) byRate.set(l.vatRateBps, (byRate.get(l.vatRateBps) || 0) + Math.abs(l.grossCents));
  const vatRateBps = [...byRate.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { lines: credit, netCents: sum('netCents'), vatCents: sum('vatCents'), grossCents: sum('grossCents'), vatRateBps };
}

/**
 * @param {string} businessId
 * @param {string} invoiceId  the invoice to correct
 * @param {{ reason: string, lineIndexes?: number[], refund?: boolean }} input  omit lineIndexes to credit what is left of the whole invoice.
 *   refund: true also refunds the credited amount through Stripe when the invoice is a paid single-visit invoice.
 * @param {string} actorUserId
 */
async function issueCreditNote(businessId, invoiceId, input, actorUserId, now = new Date()) {
  const reason = String((input && input.reason) || '').trim();
  if (reason.length < 3) throw httpError(422, 'Give a reason for the credit note');
  if (reason.length > 500) throw httpError(422, 'The reason is too long (500 characters at most)');

  const orig = await prisma.invoice.findFirst({ where: { id: invoiceId, businessId } });
  if (!orig) throw httpError(404, 'Invoice not found');
  if (orig.kind === 'CREDIT_NOTE') throw httpError(422, 'A credit note cannot be credited');

  const lines = Array.isArray(orig.lines) ? orig.lines : [];
  const chosen = selectLines(lines, orig.creditedLines, input && input.lineIndexes);
  const totals = buildCreditLines(lines, chosen);
  const fully = (orig.creditedLines || []).length + chosen.length === lines.length;
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { timezone: true } });
  const timeZone = (business && business.timezone) || 'Europe/Amsterdam';
  const visitIds = [...new Set(chosen.map((i) => lines[i].bookingId).filter(Boolean))];

  const created = await prisma.$transaction(async (tx) => {
    // Claim the lines first: if another credit note took any of them meanwhile, nothing is written.
    const claimed = await tx.invoice.updateMany({
      where: { id: orig.id, businessId, NOT: { creditedLines: { hasSome: chosen } } },
      data: {
        creditedLines: { push: chosen },
        creditedCents: { increment: -totals.grossCents },
        // Fully credited: the month may be invoiced again.
        ...(fully && orig.kind === 'MONTHLY' ? { periodKey: null } : {}),
      },
    });
    if (claimed.count !== 1) throw httpError(409, 'Those lines were credited in the meantime. Reload and check.');

    const counter = await tx.invoiceCounter.upsert({
      where: { businessId },
      create: { businessId, lastSequence: 1 },
      update: { lastSequence: { increment: 1 } },
    });
    const note = await tx.invoice.create({
      data: {
        businessId,
        bookingId: null,
        customerId: orig.customerId,
        kind: 'CREDIT_NOTE',
        creditsInvoiceId: orig.id,
        creditsNumber: orig.number,
        creditReason: reason,
        sequence: counter.lastSequence,
        number: formatNumber(now, counter.lastSequence, timeZone),
        currency: orig.currency,
        vatRateBps: totals.vatRateBps,
        netCents: totals.netCents,
        vatCents: totals.vatCents,
        grossCents: totals.grossCents,
        supplier: orig.supplier,
        customerSnapshot: orig.customerSnapshot,
        lines: totals.lines,
        issuedAt: now,
        dueAt: null,
        paidAt: null,
      },
    });
    if (visitIds.length && orig.kind === 'MONTHLY') {
      await tx.booking.updateMany({ where: { monthlyInvoiceId: orig.id, id: { in: visitIds } }, data: { monthlyInvoiceId: null } });
    }
    return note;
  });

  await audit({
    businessId,
    actorUserId,
    action: 'CREDIT_NOTE_ISSUED',
    entityType: 'Invoice',
    entityId: created.id,
    metadata: { number: created.number, credits: orig.number, grossCents: created.grossCents, lines: chosen.length, fully, reason },
  });
  const result = { ...created, originalPaid: !!orig.paidAt };
  if (input && input.refund === true) Object.assign(result, await refundCredit({ orig, created, businessId, actorUserId }));
  return result;
}

/**
 * Pays back a credit note through Stripe. Only for a paid invoice tied to one
 * booking that was paid by Stripe (monthly invoices bundle many payments, so
 * those are refunded by hand). Never throws: the credit note already exists, so
 * a failed refund is reported as refundError and staff can retry from Stripe.
 */
async function refundCredit({ orig, created, businessId, actorUserId }) {
  const amountCents = Math.abs(created.grossCents);
  const skip = (refundError) => ({ refunded: false, refundError });
  if (!orig.paidAt) return skip('The invoice is not paid, so there is nothing to refund');
  if (!orig.bookingId) return skip('Refunds are only automatic for single-visit invoices; refund this one in Stripe');
  if (!(amountCents > 0)) return skip('Nothing to refund');
  try {
    const booking = await prisma.booking.findFirst({
      where: { id: orig.bookingId, businessId },
      select: { stripePaymentIntentId: true, amountPaidCents: true, business: { select: { stripeConnectedAccountId: true } } },
    });
    if (!booking || !booking.stripePaymentIntentId) return skip('This visit was not paid through Stripe; refund the customer yourself');
    if (booking.amountPaidCents != null && amountCents > booking.amountPaidCents) return skip('The credit is more than was paid online; refund the customer yourself');
    const refund = await createRefund({
      paymentIntentId: booking.stripePaymentIntentId,
      amountCents,
      reason: 'requested_by_customer',
      connectedAccountId: booking.business && booking.business.stripeConnectedAccountId,
      idempotencyKey: `credit-note-refund:${created.id}`,
    });
    if (!refund) return skip('No payment to refund against');
    await audit({ businessId, actorUserId, action: 'CREDIT_NOTE_REFUNDED', entityType: 'Invoice', entityId: created.id, metadata: { refundId: refund.id, amountCents } });
    return { refunded: true, refundId: refund.id, refundedCents: amountCents };
  } catch (e) {
    logger.error('credit note refund failed', { invoiceId: created.id, error: e.message });
    return skip('Stripe refused the refund: ' + e.message);
  }
}

module.exports = { issueCreditNote, selectLines, buildCreditLines, owedCents };
