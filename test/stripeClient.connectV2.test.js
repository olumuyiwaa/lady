jest.mock('../src/config/database.js', () => ({ business: { update: jest.fn() }, user: { update: jest.fn() } }));
const mockStripe = {
  accounts: { create: jest.fn() },
  accountLinks: { create: jest.fn().mockResolvedValue({ url: 'https://v1.link' }) },
};
jest.mock('stripe', () => jest.fn(() => mockStripe));

process.env.STRIPE_SECRET_KEY = 'sk_test_x';
process.env.CLEANER_URL = 'https://cleaners.example.nl';
const prisma = require('../src/config/database.js');
const client = require('../src/lib/stripeClient');

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

describe('connected accounts are created with Accounts v2', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.PLATFORM_COUNTRY;
    global.fetch = jest.fn();
  });

  test('a cleaner gets a v2 express recipient account, never POST /v1/accounts', async () => {
    global.fetch
      .mockResolvedValueOnce(okJson({ id: 'acct_new' }))
      .mockResolvedValueOnce(okJson({ url: 'https://connect.stripe.com/onboard' }));

    const out = await client.createCleanerConnectAccountAndLink({ id: 'u1', email: 'a@b.nl', firstName: 'Amira', lastName: 'Bakker' });

    expect(out).toEqual({ accountId: 'acct_new', url: 'https://connect.stripe.com/onboard' });
    expect(mockStripe.accounts.create).not.toHaveBeenCalled();
    expect(mockStripe.accountLinks.create).not.toHaveBeenCalled();

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.stripe.com/v2/core/accounts');
    expect(init.headers['Stripe-Version']).toBe('2026-11-18.endive');
    expect(init.headers.Authorization).toBe('Bearer sk_test_x');
    expect(JSON.parse(init.body)).toEqual({
      contact_email: 'a@b.nl',
      display_name: 'Amira Bakker',
      identity: { country: 'NL', entity_type: 'individual', individual: { given_name: 'Amira', surname: 'Bakker', email: 'a@b.nl' } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
      dashboard: 'express',
      defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
      metadata: { userId: 'u1' },
    });
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { stripeConnectedAccountId: 'acct_new' } });

    const [linkUrl, linkInit] = global.fetch.mock.calls[1];
    expect(linkUrl).toBe('https://api.stripe.com/v2/core/account_links');
    expect(JSON.parse(linkInit.body)).toEqual({
      account: 'acct_new',
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          configurations: ['recipient'],
          refresh_url: 'https://cleaners.example.nl/cleaner/earnings?stripe=refresh',
          return_url: 'https://cleaners.example.nl/cleaner/earnings?stripe=return',
        },
      },
    });
  });

  test('a business gets a v2 express merchant account in PLATFORM_COUNTRY', async () => {
    process.env.PLATFORM_COUNTRY = 'be';
    global.fetch.mockResolvedValueOnce(okJson({ id: 'acct_biz' })).mockResolvedValueOnce(okJson({ url: 'https://onb' }));
    const out = await client.createConnectAccountAndLink({ id: 'b1', name: 'Tod', customDomain: null });
    expect(out.accountId).toBe('acct_biz');
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.identity.country).toBe('BE');
    expect(body.configuration).toEqual({ merchant: { capabilities: { card_payments: { requested: true } } } });
    expect(body.metadata).toEqual({ businessId: 'b1' });
  });

  test('an existing (v1-era) account keeps using the v1 link, and falls back to v2 if that fails', async () => {
    const user = { id: 'u1', email: 'a@b.nl', stripeConnectedAccountId: 'acct_old' };
    const first = await client.createCleanerConnectAccountAndLink(user);
    expect(first.url).toBe('https://v1.link');
    expect(global.fetch).not.toHaveBeenCalled();

    mockStripe.accountLinks.create.mockRejectedValueOnce(new Error('nope'));
    global.fetch.mockResolvedValueOnce(okJson({ url: 'https://v2.link' }));
    const second = await client.createCleanerConnectAccountAndLink(user);
    expect(second.url).toBe('https://v2.link');
  });

  test('a Stripe v2 error becomes a 400 carrying Stripe\'s message', async () => {
    global.fetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: { message: 'bad', code: 'capability_not_available_in_country' } }) });
    await expect(client.createCleanerConnectAccountAndLink({ id: 'u1', email: 'a@b.nl' })).rejects.toMatchObject({ status: 400, message: 'bad', code: 'capability_not_available_in_country' });
  });
});
