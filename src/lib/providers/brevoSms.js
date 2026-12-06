/**
 * SMS through Brevo (https://developers.brevo.com/docs/transactional-sms-endpoints).
 *   BREVO_API_KEY       the v3 API key
 *   BREVO_SMS_SENDER    sender name shown to the customer: up to 11 letters/digits
 *                       (no spaces), or a number of up to 15 digits
 */
const { postJson } = require('./http');

const enabled = () => !!(process.env.BREVO_API_KEY && process.env.BREVO_SMS_SENDER);

/** Brevo wants the number with its country code and no "+" or spaces. */
function formatRecipient(to) {
  return String(to || '').replace(/[^\d]/g, '');
}

/** Alphanumeric senders are capped at 11 characters; strip anything Brevo may reject. */
function formatSender(sender) {
  const s = String(sender || '').trim();
  if (/^\+?\d+$/.test(s)) return s.replace(/^\+/, '').slice(0, 15);
  return s.replace(/[^A-Za-z0-9]/g, '').slice(0, 11);
}

async function sendSms({ to, body }) {
  const recipient = formatRecipient(to);
  if (!recipient) throw new Error('Brevo SMS: no recipient number');
  return postJson('https://api.brevo.com/v3/transactionalSMS/send', {
    headers: { 'api-key': process.env.BREVO_API_KEY, accept: 'application/json' },
    body: {
      sender: formatSender(process.env.BREVO_SMS_SENDER),
      recipient,
      content: body,
      type: 'transactional',
      unicodeEnabled: true,
    },
    label: 'Brevo SMS',
  });
}

module.exports = { enabled, sendSms, formatRecipient, formatSender };
