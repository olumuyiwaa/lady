/**
 * Regression: for the platform's own ("direct") account the request options were
 * an empty object, which stripe-node rejects with "Unknown arguments ([object
 * Object])", so no checkout session was ever created. Runs the real SDK against
 * a local HTTP server.
 */
const http = require('http');
const Stripe = require('stripe');

let server;
let headers;
let stripe;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    headers = req.headers;
    res.setHeader('content-type', 'application/json');
    res.end('{"id":"cs_test_1","url":"https://checkout.stripe.test/x"}');
  });
  await new Promise((r) => server.listen(0, r));
  stripe = Stripe('sk_test_x', { host: '127.0.0.1', port: server.address().port, protocol: 'http' });
});
afterAll(() => new Promise((r) => server.close(r)));

jest.mock('../src/config/database', () => ({}));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }));

describe('Stripe request options for the account', () => {
  const { DIRECT_ACCOUNT } = require('../src/lib/stripeClient');
  // Re-derive through the module under test by exercising its exported helper.
  const { _acct } = require('../src/lib/stripeClient');

  test('direct account: accepted by stripe-node and sends no Stripe-Account header', async () => {
    const s = await stripe.checkout.sessions.create({ mode: 'payment' }, _acct(DIRECT_ACCOUNT));
    expect(s.id).toBe('cs_test_1');
    expect(headers['stripe-account']).toBeUndefined();
  });

  test('a connected account sends the header', async () => {
    await stripe.checkout.sessions.create({ mode: 'payment' }, _acct('acct_123'));
    expect(headers['stripe-account']).toBe('acct_123');
  });

  test('no account at all is accepted too', async () => {
    await expect(stripe.checkout.sessions.create({ mode: 'payment' }, _acct(null))).resolves.toBeTruthy();
  });
});
