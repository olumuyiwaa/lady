#!/usr/bin/env node
/**
 * Stripe test-mode checks for the launch list. Uses a TEST key only and your
 * own Stripe account; it never touches the database.
 *
 *   STRIPE_SECRET_KEY=sk_test_... API_BASE_URL=https://staging.example.com/api/v1 node scripts/stripeTestRun.js
 *
 * Checks:
 *   1. the key is a test key
 *   2. the webhook endpoint for API_BASE_URL exists, is enabled and listens to every event the API handles
 *   3. iDEAL, Bancontact and SEPA Direct Debit are enabled for the account (payment method configuration)
 *   4. off-session charges behave as the "charge me after the clean" flow expects:
 *        success (4242), declined (0002), needs 3-D Secure (3155 -> authentication_required),
 *        SEPA test IBAN (NL39RABO0300065264 mandate flow is confirmed by hand, see the output)
 * Exit code 1 when a check fails. Remove the test customer it creates at the end.
 */
const Stripe = require('stripe');

const KEY = process.env.STRIPE_SECRET_KEY || '';
const BASE = (process.env.API_BASE_URL || '').replace(/\/$/, '');
const REQUIRED_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.expired',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.dispute.created',
  'charge.dispute.closed',
  'refund.created',
  'refund.updated',
];
const results = [];
const check = async (name, fn) => {
  try { results.push({ name, ok: true, detail: (await fn()) || '' }); } catch (e) { results.push({ name, ok: false, detail: e.message }); }
};
const expect = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  if (!KEY.startsWith('sk_test_')) {
    console.error('Set STRIPE_SECRET_KEY to a TEST key (sk_test_...). Refusing to run against live mode.');
    process.exit(2);
  }
  const stripe = new Stripe(KEY);

  await check('webhook endpoint listens to every event the API handles', async () => {
    expect(BASE, 'set API_BASE_URL');
    const url = `${BASE.replace(/\/api\/v1$/, '')}/api/v1/webhooks/stripe`;
    const list = await stripe.webhookEndpoints.list({ limit: 100 });
    const ep = list.data.find((e) => e.url === url);
    expect(ep, `no webhook endpoint for ${url}`);
    expect(ep.status === 'enabled', `endpoint is ${ep.status}`);
    if (!ep.enabled_events.includes('*')) {
      const missing = REQUIRED_EVENTS.filter((e) => !ep.enabled_events.includes(e));
      expect(missing.length === 0, `missing events: ${missing.join(', ')}`);
    }
    return url;
  });

  await check('iDEAL, Bancontact and SEPA Direct Debit are enabled', async () => {
    const cfgs = await stripe.paymentMethodConfigurations.list({ limit: 10 });
    const cfg = cfgs.data.find((c) => c.is_default) || cfgs.data[0];
    expect(cfg, 'no payment method configuration found');
    const off = ['ideal', 'bancontact', 'sepa_debit'].filter((m) => !(cfg[m] && cfg[m].display_preference && cfg[m].display_preference.value === 'on'));
    expect(off.length === 0, `not enabled: ${off.join(', ')} (Dashboard > Settings > Payment methods)`);
  });

  const customer = await stripe.customers.create({ name: 'SMOKE TEST (delete me)', metadata: { smoke: '1' } });
  const charge = async (token) => {
    const pm = await stripe.paymentMethods.create({ type: 'card', card: { token } });
    await stripe.paymentMethods.attach(pm.id, { customer: customer.id });
    return stripe.paymentIntents.create({
      amount: 100, currency: 'eur', customer: customer.id, payment_method: pm.id, off_session: true, confirm: true,
    });
  };

  await check('off-session charge succeeds with a normal card', async () => {
    const pi = await charge('tok_visa');
    expect(pi.status === 'succeeded', `status ${pi.status}`);
    await stripe.refunds.create({ payment_intent: pi.id });
    return `${pi.id} charged and refunded`;
  });
  await check('off-session charge with a declined card fails cleanly', async () => {
    try { await charge('tok_chargeDeclined'); } catch (e) {
      expect(e.code === 'card_declined', `unexpected error ${e.code}`);
      return 'card_declined';
    }
    throw new Error('declined card was charged');
  });
  await check('off-session charge on a 3-D Secure card asks for authentication', async () => {
    try { await charge('tok_threeDSecureRequired'); } catch (e) {
      expect(e.code === 'authentication_required', `unexpected error ${e.code}`);
      return 'authentication_required (API must mark ACTION_REQUIRED)';
    }
    throw new Error('3-D Secure card was charged without authentication');
  });

  try { await stripe.customers.del(customer.id); } catch { /* best effort */ }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
  console.log('\nBy hand (cannot be scripted): pay one booking with the iDEAL test bank, tick "charge me after the clean" with iDEAL (creates a SEPA mandate), complete the job, confirm one charge; then confirm the booking turns PAID and an invoice appears.');
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
