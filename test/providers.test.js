jest.mock('../src/config/database.js', () => ({}));
jest.mock('../src/lib/queue', () => ({ enqueue: jest.fn(), sendEmail: jest.fn(), sendSms: jest.fn() }), { virtual: true });
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const OLD = process.env;
const ok = (data, status = 200) => ({ ok: status < 400, status, statusText: 'x', text: async () => JSON.stringify(data) });

function load(env) {
  jest.resetModules();
  process.env = { ...OLD, NOTIFICATION_QUEUE: 'false' };
  for (const k of ['RESEND_API_KEY', 'SENDGRID_API_KEY', 'SMTP_HOST', 'SMTP_USER', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM', 'TWILIO_FROM_NUMBER', 'BREVO_API_KEY', 'BREVO_SMS_SENDER', 'SMS_PROVIDER']) delete process.env[k];
  Object.assign(process.env, env);
  return require('../src/lib/notificationClient');
}

beforeEach(() => { global.fetch = jest.fn(); });
afterEach(() => { process.env = OLD; });

describe('Resend email', () => {
  test('posts the message to the Resend API with the key and mapped fields', async () => {
    const client = load({ RESEND_API_KEY: 're_123', EMAIL_FROM: 'Tod <no-reply@todscleaning.nl>' });
    global.fetch.mockResolvedValue(ok({ id: 'e1' }));
    await client._sendEmailNow({
      to: 'a@x.nl', subject: 'Hi', text: 'Hello', replyTo: 'office@todscleaning.nl',
      attachments: [{ filename: 'inv.pdf', content: 'QUJD', type: 'application/pdf' }],
    });
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers.Authorization).toBe('Bearer re_123');
    expect(JSON.parse(init.body)).toEqual({
      from: 'Tod <no-reply@todscleaning.nl>', to: ['a@x.nl'], subject: 'Hi', text: 'Hello',
      reply_to: 'office@todscleaning.nl', attachments: [{ filename: 'inv.pdf', content: 'QUJD' }],
    });
  });

  test('counts as configured, and wins over SendGrid', async () => {
    const client = load({ RESEND_API_KEY: 're_123', SENDGRID_API_KEY: 'SG.x' });
    expect(client.isEmailConfigured()).toBe(true);
    global.fetch.mockResolvedValue(ok({ id: 'e1' }));
    await client._sendEmailNow({ to: 'a@x.nl', subject: 's', text: 't' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('a Resend failure falls through (here to the log-only fallback) instead of throwing', async () => {
    const client = load({ RESEND_API_KEY: 're_123' });
    global.fetch.mockResolvedValue(ok({ message: 'domain not verified' }, 403));
    await expect(client._sendEmailNow({ to: 'a@x.nl', subject: 's', text: 't' })).resolves.toBeUndefined();
  });

  test('without any provider email is not configured', () => {
    expect(load({}).isEmailConfigured()).toBe(false);
  });
});

describe('Brevo SMS', () => {
  const env = { BREVO_API_KEY: 'xkeysib-1', BREVO_SMS_SENDER: 'Tod Cleaning Services' };

  test('posts to Brevo with a cleaned sender and a digits-only recipient', async () => {
    const client = load(env);
    expect(client.smsProvider()).toBe('brevo');
    global.fetch.mockResolvedValue(ok({ messageId: 1 }, 201));
    await client._sendSmsNow({ to: '+31 6 1234 5678', body: 'Code 123456' });
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/transactionalSMS/send');
    expect(init.headers['api-key']).toBe('xkeysib-1');
    expect(JSON.parse(init.body)).toEqual({
      sender: 'TodCleaning', recipient: '31612345678', content: 'Code 123456', type: 'transactional', unicodeEnabled: true,
    });
  });

  test('an error from Brevo is thrown so the queue retries it', async () => {
    const client = load(env);
    global.fetch.mockResolvedValue(ok({ message: 'Not enough credits' }, 400));
    await expect(client._sendSmsNow({ to: '+31612345678', body: 'x' })).rejects.toThrow(/Brevo SMS responded 400: Not enough credits/);
  });

  test('sender and recipient formatting', () => {
    const { formatSender, formatRecipient } = require('../src/lib/providers/brevoSms');
    expect(formatSender('Tod Cleaning Services')).toBe('TodCleaning');
    expect(formatSender('+31201234567')).toBe('31201234567');
    expect(formatRecipient('+31 (0)6-1234 5678')).toBe('310612345678');
  });
});

describe('SMS provider choice', () => {
  const twilioEnv = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: '+31000000000' };
  test('none configured', () => {
    const c = load({});
    expect(c.smsProvider()).toBeNull();
    expect(c.isSmsConfigured()).toBe(false);
  });
  test('Twilio alone is used as before', () => {
    jest.doMock('twilio', () => jest.fn(() => ({ messages: { create: jest.fn() } })));
    expect(load(twilioEnv).smsProvider()).toBe('twilio');
  });
  test('Brevo is preferred when both are set, unless SMS_PROVIDER says otherwise', () => {
    jest.doMock('twilio', () => jest.fn(() => ({ messages: { create: jest.fn() } })));
    const both = { ...twilioEnv, BREVO_API_KEY: 'k', BREVO_SMS_SENDER: 'Tod' };
    expect(load(both).smsProvider()).toBe('brevo');
    expect(load({ ...both, SMS_PROVIDER: 'twilio' }).smsProvider()).toBe('twilio');
  });
  test('forcing a provider that is not configured means none', () => {
    expect(load({ SMS_PROVIDER: 'brevo', BREVO_API_KEY: 'k' }).smsProvider()).toBeNull();
  });
  test('Brevo needs both key and sender', () => {
    expect(load({ BREVO_API_KEY: 'k' }).smsProvider()).toBeNull();
  });
});
