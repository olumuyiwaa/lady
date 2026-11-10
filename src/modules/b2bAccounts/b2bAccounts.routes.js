/**
 * Business accounts, manager side (owner / manager only).
 *   GET    /b2b-accounts?month=YYYY-MM                         companies with the month's quality figures
 *   GET    /b2b-accounts/:customerId/quality?month=            per-branch report (JSON)
 *   GET    /b2b-accounts/:customerId/quality.pdf?month=        the same as a PDF
 *   GET    /b2b-accounts/:customerId/locations                 branches that can be assigned
 *   GET    /b2b-accounts/:customerId/members                   team members
 *   POST   /b2b-accounts/:customerId/members                   add one
 *   PUT    /b2b-accounts/:customerId/members/:memberId         change role / branches / details
 *   DELETE /b2b-accounts/:customerId/members/:memberId         switch access off
 *   GET    /b2b-accounts/:customerId/invoices                  the company's monthly invoices
 *   GET    /b2b-accounts/:customerId/invoices/preview?month=   what the month's invoice would bill, and what is left off
 *   POST   /b2b-accounts/:customerId/invoices/monthly          issue the month's invoice { month: 'YYYY-MM' } (idempotent)
 *   POST   /b2b-accounts/:customerId/invoices/:invoiceId/paid  record payment { paidAt? }
 *   POST   /b2b-accounts/:customerId/invoices/:invoiceId/email email the invoice / credit note (PDF + UBL) to the billing address; also resend
 *   POST   /b2b-accounts/:customerId/invoices/:invoiceId/credit-note  { reason, lineIndexes?, send? }
 * `send: true` on issue / credit-note emails it best-effort; the response then has emailed, to, emailError.
 * Open an invoice with GET /invoices/:id/html (or /ubl) as for any other invoice.
 */
const express = require('express');
const { body } = require('express-validator');
const service = require('./b2bAccounts.service');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { scopeToBusiness } = require('../../middleware/scopeToBusiness');
const validate = require('../../middleware/validate');
const { success } = require('../../utils/response');

const monthly = require('../invoices/monthlyInvoices.service');
const invoiceMail = require('../invoices/invoiceMail.service');
const credit = require('../invoices/creditNotes.service');

const router = express.Router();
router.use(authenticate, scopeToBusiness, requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'));

const wrap = (fn, status = 200) => async (req, res, next) => {
  try {
    return success(res, status, await fn(req));
  } catch (err) {
    next(err);
  }
};

const memberBody = [
  body('firstName').optional().isString(),
  body('lastName').optional().isString(),
  body('email').optional({ values: 'falsy' }).isEmail(),
  body('phone').optional({ values: 'falsy' }).isString(),
  body('role').optional().isIn(['ADMIN', 'BRANCH_MANAGER']),
  body('locationKeys').optional().isArray({ max: 200 }),
  body('isActive').optional().isBoolean({ strict: true }),
];

router.get('/', wrap((req) => service.list(req.businessId, req.query.month)));
router.get('/:customerId/quality', wrap((req) => service.quality(req.businessId, req.params.customerId, req.query.month)));
router.get('/:customerId/quality.pdf', async (req, res, next) => {
  try {
    const pdf = await service.qualityPdf(req.businessId, req.params.customerId, req.query.month);
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : 'report';
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="quality-${month}.pdf"`, 'Cache-Control': 'private, no-store' });
    return res.send(pdf);
  } catch (err) {
    next(err);
  }
});
router.get('/:customerId/locations', wrap((req) => service.listLocations(req.businessId, req.params.customerId)));
router.get('/:customerId/members', wrap((req) => service.listMembers(req.businessId, req.params.customerId)));
router.post('/:customerId/members', memberBody, validate, wrap((req) => service.createMember(req.businessId, req.params.customerId, req.body), 201));
router.put('/:customerId/members/:memberId', memberBody, validate, wrap((req) => service.updateMember(req.businessId, req.params.customerId, req.params.memberId, req.body)));
router.delete('/:customerId/members/:memberId', wrap((req) => service.removeMember(req.businessId, req.params.customerId, req.params.memberId)));

router.get('/:customerId/invoices', wrap((req) => monthly.listMonthly(req.businessId, req.params.customerId)));
router.get('/:customerId/invoices/preview', wrap((req) => monthly.previewMonthly(req.businessId, req.params.customerId, req.query.month)));
router.post(
  '/:customerId/invoices/monthly',
  [body('month').matches(/^\d{4}-(0[1-9]|1[0-2])$/), body('send').optional().isBoolean().toBoolean()],
  validate,
  wrap(async (req) => {
    const inv = await monthly.issueMonthly(req.businessId, req.params.customerId, req.body.month, req.user.id);
    if (!req.body.send) return inv;
    return { ...inv, ...(await invoiceMail.trySendInvoiceEmail(req.businessId, req.params.customerId, inv.id, req.user.id)) };
  }, 201)
);
// Email an invoice or credit note to the company's billing address (also: resend).
router.post(
  '/:customerId/invoices/:invoiceId/email',
  wrap((req) => invoiceMail.sendInvoiceEmail(req.businessId, req.params.customerId, req.params.invoiceId, req.user.id))
);
// Credit an invoice from the account screen; optionally email the credit note.
router.post(
  '/:customerId/invoices/:invoiceId/credit-note',
  [
    body('reason').isString().trim().isLength({ min: 3, max: 500 }),
    body('lineIndexes').optional().isArray({ min: 1, max: 2000 }),
    body('lineIndexes.*').optional().isInt({ min: 0 }).toInt(),
    body('send').optional().isBoolean().toBoolean(),
  ],
  validate,
  wrap(async (req) => {
    const note = await credit.issueCreditNote(req.businessId, req.params.invoiceId, req.body, req.user.id);
    if (!req.body.send) return note;
    return { ...note, ...(await invoiceMail.trySendInvoiceEmail(req.businessId, req.params.customerId, note.id, req.user.id)) };
  }, 201)
);
router.post(
  '/:customerId/invoices/:invoiceId/paid',
  [body('paidAt').optional({ values: 'falsy' }).isISO8601()],
  validate,
  wrap((req) => monthly.markPaid(req.businessId, req.params.customerId, req.params.invoiceId, req.user.id, req.body.paidAt ? new Date(req.body.paidAt) : new Date()))
);

module.exports = router;
