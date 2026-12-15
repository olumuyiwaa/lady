const Stripe = require('stripe');
const prisma = require('../config/database');
const logger = require('../config/logger');

/**
 * Tod Cleaning Services takes payments on its own Stripe account (no Stripe Connect).
 * The business row stores DIRECT_ACCOUNT in stripeConnectedAccountId so every
 * existing "is Stripe set up?" check keeps working, and this helper turns that
 * marker into "no stripeAccount header" so Stripe uses our own account.
 */
const DIRECT_ACCOUNT = 'direct';
// Never an empty object: stripe-node does not recognise `{}` as request options
// and throws "Unknown arguments ([object Object])". `stripeAccount: undefined`
// is recognised as options and sends no Stripe-Account header.
const acct = (id) => ({ stripeAccount: id && id !== DIRECT_ACCOUNT ? id : undefined });

function defaultCurrency() {
  return (process.env.DEFAULT_CURRENCY || 'eur').toLowerCase();
}

// Payment methods offered at checkout. Job payments are DIRECT charges on the
// business's own connected account, so which methods appear (card, iDEAL, ...)
// is governed by that account's payment-method settings. Leave
// CHECKOUT_PAYMENT_METHODS unset to use Stripe's dynamic payment methods
// (recommended: iDEAL then shows up automatically for EUR when the account has
// it enabled). Set it (comma separated, e.g. "card,ideal") only to force a
// fixed list; EUR-only methods are then dropped for other currencies.
const EUR_ONLY_METHODS = ['ideal', 'bancontact', 'sepa_debit', 'eps', 'p24'];
function checkoutPaymentMethods(currency) {
  const raw = process.env.CHECKOUT_PAYMENT_METHODS;
  if (!raw || !raw.trim()) return undefined;
  const configured = raw.split(',').map((m) => m.trim()).filter(Boolean);
  const isEur = (currency || defaultCurrency()).toLowerCase() === 'eur';
  const methods = isEur ? configured : configured.filter((m) => !EUR_ONLY_METHODS.includes(m));
  return methods.length ? methods : ['card'];
}
const paymentMethodTypes = (currency) => {
  const methods = checkoutPaymentMethods(currency);
  return methods ? { payment_method_types: methods } : {};
};

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2022-11-15' });

function appUrl() {
  return process.env.APP_URL || 'http://localhost:3000';
}

/**
 * Stripe issues a separate signing secret per webhook endpoint, and events for
 * connected accounts (account.updated, and every direct-charge event) arrive on
 * a "Connect" endpoint while platform events arrive on an "Account" endpoint.
 * List every secret in STRIPE_WEBHOOK_SECRETS (comma separated); the legacy
 * single STRIPE_WEBHOOK_SECRET is still honoured. An event is accepted if any
 * of them verifies it.
 */
function webhookSecrets() {
  return [process.env.STRIPE_WEBHOOK_SECRETS, process.env.STRIPE_WEBHOOK_SECRET]
    .filter(Boolean)
    .join(',')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

async function retrieveEvent(rawBody, sig) {
  const secrets = webhookSecrets();
  if (secrets.length === 0) return null;
  let lastErr;
  for (const secret of secrets) {
    try {
      return stripe.webhooks.constructEvent(rawBody, sig, secret);
    } catch (err) {
      lastErr = err;
    }
  }
  logger.error('stripe webhook verification failed', { message: lastErr && lastErr.message });
  throw lastErr;
}

/**
 * Platform fee on each job-level payment, in basis points (150 = 1.5%).
 * Tod Cleaning Services keeps the full payment, so this must stay 0: server.js refuses
 * to start when PLATFORM_APPLICATION_FEE_BPS is non-zero. Kept (rather than
 * removed) so the checkout/refund code paths that read it need no change.
 */
function getApplicationFeeBps() {
  const raw = process.env.PLATFORM_APPLICATION_FEE_BPS;
  const n = raw ? parseInt(raw, 10) : 0;
  return Number.isFinite(n) && n >= 0 ? n : 0;
}


/**
 * Accounts v2 (POST /v2/core/accounts). Stripe no longer lets new Connect
 * platforms create connected accounts with POST /v1/accounts ("Stripe no longer
 * recommends Accounts v1 ..."). Only *creation* moved: account links, transfers,
 * direct charges, accounts.retrieve and account.updated events keep working with
 * v2 accounts, so the rest of this file is unchanged.
 *
 * stripe-node 16 has no v2 namespace, so these two calls go through the REST
 * API directly. STRIPE_V2_API_VERSION pins the version they are written for.
 */
const STRIPE_V2_API_VERSION = process.env.STRIPE_V2_API_VERSION || '2026-11-18.endive';

async function stripeV2Request(path, body, idempotencyKey) {
  const res = await fetch(`https://api.stripe.com${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY || ''}`,
      'Stripe-Version': STRIPE_V2_API_VERSION,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = json && json.error ? json.error : {};
    const err = new Error(detail.message || `Stripe ${path} failed with HTTP ${res.status}`);
    err.status = res.status >= 500 ? 502 : 400;
    err.type = detail.type;
    err.code = detail.code;
    throw err;
  }
  return json;
}

/** Country (ISO, upper case) connected accounts are created in. */
function connectAccountCountry() {
  return (process.env.PLATFORM_COUNTRY || 'NL').toUpperCase();
}

/**
 * Express accounts need fees_collector "application". Who collects losses
 * depends on how money moves (Stripe: "Losses collector can only be
 * application for the set of configurations this account has"):
 *  - recipient accounts (cleaners, paid by transfer) -> the platform: "application".
 *    The platform profile in the Stripe Dashboard (Connect -> Platform profile)
 *    must accept loss liability, or account creation is refused.
 *  - merchant accounts (businesses, direct charges) -> "stripe" (managed risk),
 *    or "application" with STRIPE_LOSSES_COLLECTOR=application.
 */
function expressResponsibilities(configuration) {
  const platformLosses = configuration === 'recipient' || process.env.STRIPE_LOSSES_COLLECTOR === 'application';
  return { fees_collector: 'application', losses_collector: platformLosses ? 'application' : 'stripe' };
}

/**
 * Creates a v2 Express connected account.
 *   configuration: 'merchant'  -> accepts payments (direct charges)
 *                  'recipient' -> receives transfers (a cleaner being paid out)
 */
async function createV2ExpressAccount({ configuration, identity, contactEmail, displayName, metadata, idempotencyKey }) {
  const capabilities =
    configuration === 'merchant'
      ? { merchant: { capabilities: { card_payments: { requested: true } } } }
      : { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } };
  const account = await stripeV2Request(
    '/v2/core/accounts',
    {
      ...(contactEmail ? { contact_email: contactEmail } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      identity: { country: connectAccountCountry(), ...identity },
      configuration: capabilities,
      dashboard: 'express',
      defaults: { responsibilities: expressResponsibilities(configuration) },
      ...(metadata ? { metadata } : {}),
    },
    idempotencyKey
  );
  return account.id;
}

/**
 * Onboarding link for an account. Accounts created before the move to v2 are
 * v1 accounts, so the classic v1 link is tried first for an existing id; the v2
 * link is used when that fails (and always for an account created just now).
 */
async function createOnboardingLink(accountId, configuration, { refreshUrl, returnUrl }, { preferV2 = false } = {}) {
  const viaV2 = async () => {
    const link = await stripeV2Request('/v2/core/account_links', {
      account: accountId,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: { refresh_url: refreshUrl, return_url: returnUrl },
      },
    });
    return link.url;
  };
  const viaV1 = async () =>
    (
      await stripe.accountLinks.create({
        account: accountId,
        refresh_url: refreshUrl,
        return_url: returnUrl,
        type: 'account_onboarding',
      })
    ).url;
  if (preferV2) return viaV2();
  try {
    return await viaV1();
  } catch (err) {
    logger.warn(`v1 account link failed for ${accountId} (${err.message}); retrying with v2`);
    return viaV2();
  }
}

/**
 * Creates a Stripe Connect Express account for a business and returns an
 * onboarding link. Express accounts push most compliance/KYC UI onto
 * Stripe's hosted flow, which is the right tradeoff for a platform this
 * size — we don't want to own identity verification.
 */
async function createConnectAccountAndLink(business, { refreshUrl, returnUrl } = {}) {
  let accountId = business.stripeConnectedAccountId;

  let createdNow = false;
  if (!accountId) {
    // business_type/entity_type is intentionally not set: many small cleaning
    // businesses are sole proprietors (individual), and forcing 'company'
    // pushes them through the wrong verification. Stripe's hosted onboarding
    // asks. PLATFORM_COUNTRY (ISO code, e.g. NL) sets the account country.
    accountId = await createV2ExpressAccount({
      configuration: 'merchant',
      displayName: business.name,
      identity: business.customDomain ? { business_details: { url: `https://${business.customDomain}` } } : {},
      metadata: { businessId: business.id },
      idempotencyKey: `connect-business-${business.id}`,
    });
    createdNow = true;
    await prisma.business.update({
      where: { id: business.id },
      data: { stripeConnectedAccountId: accountId },
    });
  }

  const appBase = process.env.APP_URL || 'http://localhost:3000';
  const url = await createOnboardingLink(
    accountId,
    'merchant',
    {
      refreshUrl: refreshUrl || `${appBase}/business-settings?stripe=refresh`,
      returnUrl: returnUrl || `${appBase}/business-settings?stripe=return`,
    },
    { preferV2: createdNow }
  );

  return { accountId, url };
}

/** Pulls current charges_enabled/payouts_enabled/details_submitted from Stripe for a connected account. */
async function getConnectAccountStatus(accountId) {
  const account = await stripe.accounts.retrieve(accountId);
  return {
    chargesEnabled: !!account.charges_enabled,
    payoutsEnabled: !!account.payouts_enabled,
    detailsSubmitted: !!account.details_submitted,
  };
}

/**
 * Creates a Stripe Connect Express account for a cleaner and returns an
 * onboarding link. Mirrors createConnectAccountAndLink for businesses, with
 * two differences: it's stored on User.stripeConnectedAccountId (a person-
 * level identity — a cleaner working for two businesses shouldn't have to
 * onboard twice, see the schema comment on User), and business_type is
 * 'individual' rather than 'company' since a cleaner is onboarding as
 * themselves, not as a registered business.
 */
async function createCleanerConnectAccountAndLink(user, { refreshUrl, returnUrl } = {}) {
  let accountId = user.stripeConnectedAccountId;

  let createdNow = false;
  if (!accountId) {
    accountId = await createV2ExpressAccount({
      configuration: 'recipient',
      contactEmail: user.email,
      displayName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email,
      identity: {
        entity_type: 'individual',
        individual: { given_name: user.firstName, surname: user.lastName, email: user.email },
      },
      metadata: { userId: user.id },
      idempotencyKey: `connect-cleaner-${user.id}`,
    });
    createdNow = true;
    await prisma.user.update({
      where: { id: user.id },
      data: { stripeConnectedAccountId: accountId },
    });
  }

  // The cleaner app has its own host when CLEANER_URL is set.
  const cleanerBase = (process.env.CLEANER_URL || process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const url = await createOnboardingLink(
    accountId,
    'recipient',
    {
      refreshUrl: refreshUrl || `${cleanerBase}/cleaner/earnings?stripe=refresh`,
      returnUrl: returnUrl || `${cleanerBase}/cleaner/earnings?stripe=return`,
    },
    { preferV2: createdNow }
  );

  return { accountId, url };
}

/**
 * Pays out a cleaner by transferring funds from the *business's* Stripe
 * Connect balance to the cleaner's own connected account.
 *
 * This is deliberately not a transfer from the platform's own balance.
 * Job payments are direct charges on the business's connected account
 * (see createDirectCheckoutSession) — Tod Cleaning Services'
 * platform account only ever holds the optional application fee, so it has
 * no cleaner-payroll funds to move. Passing { stripeAccount:
 * businessConnectedAccountId } makes Stripe create the Transfer as that
 * connected account, moving money out of *its* balance to the cleaner's
 * connected account — the same "platform-facilitated, connected-account-
 * funded" pattern used for marketplaces paying sub-recipients.
 *
 * NOTE: unverified. Stripe may only allow the platform to create Transfers to
 * connected accounts; payroll.service gates this behind
 * ENABLE_STRIPE_CLEANER_PAYOUTS until it is proven in test mode.
 *
 * Throws a 402 if the business's connected balance can't cover it (Stripe's
 * balance_insufficient), so the caller can surface "insufficient balance,
 * try again once more job payments have settled" instead of a generic 500.
 */
async function payCleanerTransfer({
  businessConnectedAccountId,
  cleanerConnectedAccountId,
  amountCents,
  currency = defaultCurrency(),
  payoutId,
  description,
}) {
  if (!process.env.STRIPE_SECRET_KEY) {
    const err = new Error('STRIPE_SECRET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  if (!businessConnectedAccountId) {
    const err = new Error('Business has not completed Stripe Connect onboarding');
    err.status = 402;
    throw err;
  }
  if (!cleanerConnectedAccountId) {
    const err = new Error('Cleaner has not completed Stripe Connect onboarding');
    err.status = 402;
    throw err;
  }
  if (!amountCents || amountCents < 1) {
    const err = new Error('Amount must be greater than 0');
    err.status = 422;
    throw err;
  }

  try {
    const transfer = await stripe.transfers.create(
      {
        amount: amountCents,
        currency: (currency || defaultCurrency()).toLowerCase(),
        destination: cleanerConnectedAccountId,
        description: description || `Cleaner payout ${payoutId || ''}`.trim(),
        metadata: { payoutId: payoutId || '' },
      },
      {
        ...acct(businessConnectedAccountId),
        // A double click or a retry must not pay the cleaner twice.
        ...(payoutId ? { idempotencyKey: `payout_${payoutId}` } : {}),
      }
    );
    return transfer;
  } catch (err) {
    if (err && err.code === 'balance_insufficient') {
      const wrapped = new Error('Business Stripe balance is insufficient to cover this payout yet');
      wrapped.status = 402;
      throw wrapped;
    }
    throw err;
  }
}

/**
 * Creates a one-time Checkout Session as a DIRECT charge on the business's own
 * connected account: the business is the merchant of record, the payment (and
 * any dispute or refund) lives on its account, it pays Stripe's fees, and the
 * money never sits in Tod Cleaning Services' balance. Tod Cleaning Services only ever collects
 * application_fee_amount, which is 0 by default (see PLATFORM_APPLICATION_FEE_BPS).
 *
 * This replaces destination charges (transfer_data.destination), under which the
 * platform was the merchant of record, carried disputes and paid the processing
 * fees - while the pricing page promises a 0% fee and that money never routes
 * through Tod Cleaning Services.
 *
 * metadata.bookingId / purpose are read back by the webhook to mark the booking
 * paid; events for these sessions arrive with event.account set.
 */
async function createDirectCheckoutSession({
  purpose,
  bookingId,
  businessId,
  connectedAccountId,
  amountCents,
  currency = defaultCurrency(),
  customerEmail,
  successUrl,
  cancelUrl,
  description,
  applyPlatformFee = true,
  expiresInMinutes,
  // Keep the payment method for charging after the clean. Only with the customer's
  // consent (saveCard): without it nothing is saved. customerId is our Customer row,
  // stripeCustomerId an existing Stripe customer to attach the method to.
  saveCard = false,
  customerId,
  stripeCustomerId,
}) {
  if (!process.env.STRIPE_SECRET_KEY) {
    const err = new Error('STRIPE_SECRET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  if (!connectedAccountId) {
    const err = new Error('Business has not completed Stripe Connect onboarding');
    err.status = 402;
    throw err;
  }
  if (!amountCents || amountCents < 50) {
    const err = new Error('Amount must be at least 50 minor units');
    err.status = 422;
    throw err;
  }

  const applicationFeeAmount = applyPlatformFee ? Math.floor((amountCents * getApplicationFeeBps()) / 10000) : 0;
  const base = process.env.APP_URL || 'http://localhost:3000';

  return stripe.checkout.sessions.create(
    {
      mode: 'payment',
      ...paymentMethodTypes(currency),
      line_items: [
        {
          price_data: {
            currency: (currency || defaultCurrency()).toLowerCase(),
            product_data: { name: description || `Cleaning ${purpose} ${bookingId}` },
            unit_amount: amountCents,
          },
          quantity: 1,
        },
      ],
      // With consent, save the payment method for later off-session charges (see
      // chargeSavedPaymentMethod below). iDEAL has no recurring mode of its own;
      // Stripe turns it into a SEPA Direct Debit mandate when this is set.
      payment_intent_data: {
        ...(saveCard ? { setup_future_usage: 'off_session' } : {}),
        // Omit entirely when 0 so a 0%-fee deployment never sends application_fee_amount: 0.
        ...(applicationFeeAmount > 0 ? { application_fee_amount: applicationFeeAmount } : {}),
      },
      // Stripe accepts either an existing customer or an e-mail, not both.
      ...(stripeCustomerId ? { customer: stripeCustomerId } : { customer_email: customerEmail || undefined }),
      // A saved method hangs off a Stripe Customer. For a first-time customer there is
      // none yet, and payment-mode Checkout only creates one when told to.
      ...(saveCard && !stripeCustomerId ? { customer_creation: 'always' } : {}),
      success_url: successUrl || `${base}/portal?payment=success&bookingId=${bookingId}`,
      cancel_url: cancelUrl || `${base}/portal?payment=cancelled&bookingId=${bookingId}`,
      ...(expiresInMinutes ? { expires_at: Math.floor(Date.now() / 1000) + Math.round(expiresInMinutes * 60) } : {}),
      metadata: { bookingId, businessId, purpose, ...(saveCard && customerId ? { saveCard: '1', customerId } : {}) },
    },
    acct(connectedAccountId)
  );
}

/**
 * Checkout in setup mode: saves a card or SEPA Direct Debit mandate and charges
 * nothing. Used when the customer agreed to be charged after the clean but no
 * deposit is due at booking time, so no payment page would otherwise be shown.
 * (iDEAL cannot be used here; it only works as a payment that sets up a mandate.)
 */
async function createSetupCheckoutSession({
  bookingId,
  businessId,
  customerId,
  connectedAccountId,
  customerEmail,
  stripeCustomerId,
  currency = defaultCurrency(),
  successUrl,
  cancelUrl,
  expiresInMinutes,
}) {
  if (!process.env.STRIPE_SECRET_KEY) {
    const err = new Error('STRIPE_SECRET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  if (!connectedAccountId) {
    const err = new Error('Business has not completed Stripe onboarding');
    err.status = 402;
    throw err;
  }
  const base = process.env.APP_URL || 'http://localhost:3000';
  const isEur = (currency || defaultCurrency()).toLowerCase() === 'eur';
  return stripe.checkout.sessions.create(
    {
      mode: 'setup',
      payment_method_types: isEur ? ['card', 'sepa_debit'] : ['card'],
      currency: (currency || defaultCurrency()).toLowerCase(),
      ...(stripeCustomerId ? { customer: stripeCustomerId } : { customer_email: customerEmail || undefined }),
      success_url: successUrl || `${base}/portal?payment=saved&bookingId=${bookingId}`,
      cancel_url: cancelUrl || `${base}/portal?payment=cancelled&bookingId=${bookingId}`,
      ...(expiresInMinutes ? { expires_at: Math.floor(Date.now() / 1000) + Math.round(expiresInMinutes * 60) } : {}),
      metadata: { bookingId, businessId, purpose: 'save_card', saveCard: '1', customerId },
    },
    acct(connectedAccountId)
  );
}

/**
 * The reusable payment method behind a completed Checkout Session (payment or
 * setup mode): { stripeCustomerId, paymentMethodId, type, brand, last4 } or null.
 * For iDEAL payments the reusable method is the SEPA Direct Debit one Stripe
 * generated from it, not the iDEAL method itself.
 */
async function reusablePaymentMethodFromSession(session, connectedAccountId) {
  const stripeCustomerId = typeof session.customer === 'string' ? session.customer : session.customer?.id || null;
  if (!stripeCustomerId) {
    logger.warn('reusable method: checkout session has no Stripe customer', { sessionId: session.id, mode: session.mode });
    return null;
  }
  const opts = acct(connectedAccountId);
  let pmId = null;
  if (session.setup_intent) {
    const siId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent.id;
    const si = await stripe.setupIntents.retrieve(siId, {}, opts);
    pmId = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id || null;
  } else if (session.payment_intent) {
    const piId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id;
    const pi = await stripe.paymentIntents.retrieve(piId, { expand: ['latest_charge'] }, opts);
    const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const generated = ch?.payment_method_details?.ideal?.generated_sepa_debit || ch?.payment_method_details?.bancontact?.generated_sepa_debit;
    pmId = generated || (typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id || null);
  }
  if (!pmId) {
    logger.warn('reusable method: no payment method on the session\'s intent', { sessionId: session.id, mode: session.mode });
    return null;
  }
  const pm = await stripe.paymentMethods.retrieve(pmId, {}, opts);
  // Only methods that can be charged without the customer present.
  if (!['card', 'sepa_debit'].includes(pm.type)) {
    logger.warn('reusable method: method type cannot be charged off-session', { sessionId: session.id, type: pm.type });
    return null;
  }
  return {
    stripeCustomerId,
    paymentMethodId: pm.id,
    type: pm.type,
    brand: pm.type === 'card' ? pm.card?.brand || null : 'sepa',
    last4: pm.type === 'card' ? pm.card?.last4 || null : pm.sepa_debit?.last4 || null,
  };
}

/** Removes a saved payment method at Stripe. Best effort: an already-detached method is not an error. */
async function detachPaymentMethod(paymentMethodId, connectedAccountId) {
  if (!paymentMethodId) return null;
  try {
    return await stripe.paymentMethods.detach(paymentMethodId, {}, acct(connectedAccountId));
  } catch (err) {
    logger.warn('could not detach payment method', { paymentMethodId, error: err.message });
    return null;
  }
}

/**
 * Charges a customer's saved payment method for a recurring job, with no
 * redirect. On an SCA challenge (common in the EU under PSD2) Stripe
 * throws `authentication_required` instead of succeeding — that's not a
 * failure to surface as an error, it's a signal for the caller to fall
 * back to emailing a payment link (createBookingCheckoutSession) so the
 * customer can complete the challenge themselves.
 */
async function chargeSavedPaymentMethod({
  connectedAccountId,
  stripeCustomerId,
  paymentMethodId,
  amountCents,
  currency = defaultCurrency(),
  bookingId,
  businessId,
  applyPlatformFee = true,
  idempotencyKey,
}) {
  if (!connectedAccountId || !stripeCustomerId || !paymentMethodId) {
    const err = new Error('Missing saved payment method for off-session charge');
    err.status = 402;
    throw err;
  }
  const applicationFeeAmount = applyPlatformFee ? Math.floor((amountCents * getApplicationFeeBps()) / 10000) : 0;
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: (currency || defaultCurrency()).toLowerCase(),
        customer: stripeCustomerId,
        payment_method: paymentMethodId,
        off_session: true,
        confirm: true,
        ...(applicationFeeAmount > 0 ? { application_fee_amount: applicationFeeAmount } : {}),
        metadata: { bookingId, businessId, purpose: 'auto_charge' },
      },
      { ...acct(connectedAccountId), ...(idempotencyKey ? { idempotencyKey } : {}) }
    );
    // 'succeeded' for cards; SEPA Direct Debit is 'processing' for a few days.
    return { paymentIntent: intent, requiresAction: intent.status === 'requires_action' };
  } catch (err) {
    if (err.code === 'authentication_required') {
      return { paymentIntent: err.raw?.payment_intent || null, requiresAction: true };
    }
    throw err;
  }
}

/** Checkout Session for the job payment itself (or the balance still owed). */
async function createBookingCheckoutSession(args) {
  return createDirectCheckoutSession({ ...args, purpose: 'job_payment', description: args.description || `Cleaning booking ${args.bookingId}` });
}

/** Deposit taken at booking time, or a post-completion tip. */
async function createAncillaryCheckoutSession(args) {
  return createDirectCheckoutSession(args);
}

/**
 * Expires an unpaid Checkout Session so a cancelled booking's payment link
 * cannot be paid afterwards. Best effort: an already-completed or expired
 * session is not an error.
 */
async function expireCheckoutSession(sessionId, connectedAccountId) {
  if (!sessionId || !connectedAccountId) return null;
  try {
    return await stripe.checkout.sessions.expire(sessionId, {}, acct(connectedAccountId));
  } catch (err) {
    logger.warn('could not expire checkout session', { sessionId, error: err.message });
    return null;
  }
}

/**
 * Refunds a prior charge, fully (amountCents omitted) or partially. Returns
 * null when there is no payment intent to refund against.
 *
 * Pass connectedAccountId for direct charges (the normal case now): the refund
 * is created on the business's account. Without it the legacy destination-charge
 * behaviour applies (reverse_transfer), which is only correct for payments made
 * before the switch to direct charges.
 */
async function createRefund({ paymentIntentId, amountCents, reason, connectedAccountId, idempotencyKey }) {
  if (!paymentIntentId) return null;
  const params = {
    payment_intent: paymentIntentId,
    ...(amountCents != null ? { amount: amountCents } : {}),
    reason: reason || 'requested_by_customer',
  };
  const opts = {
    ...acct(connectedAccountId),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
  if (!connectedAccountId) params.reverse_transfer = true;
  if (getApplicationFeeBps() > 0) params.refund_application_fee = true;
  return stripe.refunds.create(params, opts);
}

module.exports = {
  DIRECT_ACCOUNT,
  _acct: acct,
  retrieveEvent,
  createConnectAccountAndLink,
  getConnectAccountStatus,
  createCleanerConnectAccountAndLink,
  _stripeV2Request: stripeV2Request,
  payCleanerTransfer,
  createBookingCheckoutSession,
  createAncillaryCheckoutSession,
  chargeSavedPaymentMethod,
  createSetupCheckoutSession,
  reusablePaymentMethodFromSession,
  detachPaymentMethod,
  expireCheckoutSession,
  createRefund,
  webhookSecrets,
  stripe,
};
