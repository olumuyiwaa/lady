const twilio = require('twilio');
const sendgrid = require('@sendgrid/mail');
const logger = require('../config/logger');
const webpush = require('./providers/webpush');
const resend = require('./providers/resend');
let queue;
// Only connect to Redis when the queue is switched on. Loading it
// unconditionally opened a connection to 127.0.0.1:6379 on every host.
if (process.env.NOTIFICATION_QUEUE === 'true') {
  try {
    const q = require('./queue');
    queue = q.notificationQueue;
  } catch (e) {
    logger.error('notification queue unavailable, sending directly', { error: e.message });
  }
}

const QUEUE_ADD_TIMEOUT_MS = 3000;

/**
 * Hands a job to the queue, but never waits on an unreachable Redis: after a
 * short timeout (or any error) the message is sent directly instead, so a
 * request is not held open and the customer still gets it.
 */
async function enqueueOrSend(name, payload, opts, sendNow) {
  if (process.env.NOTIFICATION_QUEUE === 'true' && queue) {
    let timer;
    try {
      await Promise.race([
        queue.add(name, payload, opts),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('queue timeout')), QUEUE_ADD_TIMEOUT_MS); }),
      ]);
      return { queued: true };
    } catch (e) {
      logger.error(`could not queue ${name}, sending directly`, { error: e.message });
    } finally {
      clearTimeout(timer);
    }
  }
  return sendNow(payload);
}

// Nodemailer 10 is ESM-only, so it is loaded with import() the first time SMTP
// is used. That works on every supported Node version, unlike require().
const SMTP_CONFIGURED = !!(process.env.SMTP_HOST && process.env.SMTP_USER);
let transporterPromise;
function getTransporter() {
  if (!SMTP_CONFIGURED) return Promise.resolve(null);
  if (!transporterPromise) {
    transporterPromise = import('nodemailer').then((mod) => {
      const nodemailer = mod.default || mod;
      return nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        secure: process.env.SMTP_SECURE === 'true',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
    }).catch((e) => {
      transporterPromise = undefined; // allow a retry on the next send
      throw e;
    });
  }
  return transporterPromise;
}

let twClient;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
  twClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
}

// .env.example documents TWILIO_FROM_NUMBER while the code read TWILIO_FROM, so
// following the example left SMS silently disabled. Accept both.
const TWILIO_FROM = () => process.env.TWILIO_FROM || process.env.TWILIO_FROM_NUMBER;

if (process.env.SENDGRID_API_KEY) {
  sendgrid.setApiKey(process.env.SENDGRID_API_KEY);
}

// Push (Firebase Cloud Messaging) — same optional-dependency, graceful-
// fallback shape as SMTP/Twilio above: if firebase-admin isn't installed or
// FIREBASE_SERVICE_ACCOUNT_JSON isn't set, sendPush() just logs and resolves
// instead of throwing, so the cleaner app / backend keep working in dev or
// in any deployment that hasn't wired push up yet.
let fcmApp;
try {
  // Either one JSON blob, or the three separate variables (the form
  // .env.example documented but the code never read).
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
    : process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY
      ? {
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
        }
      : null;
  if (serviceAccount) {
    const admin = require('firebase-admin');
    fcmApp = admin.apps.length
      ? admin.app()
      : admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }
} catch (e) {
  logger.error('Failed to initialize firebase-admin for push notifications', e);
  fcmApp = undefined;
}

/**
 * attachments: [{ filename, content (base64 string), type }]. Mapped to each provider's shape.
 * Base64 text (not Buffers) so the payload survives the notification queue as JSON.
 */
async function _sendEmailNow({ to, subject, text, html, from, replyTo, attachments }) {
  from = from || process.env.EMAIL_FROM || 'no-reply@todscleaning.nl';
  // Providers are tried in this order; one that is configured but fails hands over to the next.
  if (resend.enabled()) {
    try {
      return await resend.sendEmail({ to, from, subject, text, html, replyTo, attachments });
    } catch (e) {
      logger.error('Resend send failed, trying the next email provider', e);
    }
  }
  if (process.env.SENDGRID_API_KEY) {
    try {
      // await, so a SendGrid failure is caught here and falls through to SMTP
      // (returning the bare promise skipped the catch entirely).
      return await sendgrid.send({
        to, from, subject, text, html,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments && attachments.length ? { attachments: attachments.map((a) => ({ content: a.content, filename: a.filename, type: a.type, disposition: 'attachment' })) } : {}),
      });
    } catch (e) {
      logger.error('sendGrid send failed, falling back to SMTP', e);
    }
  }

  const transporter = await getTransporter();
  if (!transporter) {
    logger.info('sendEmail fallback (no Resend, SendGrid or SMTP):', { to, subject });
    return Promise.resolve();
  }

  return transporter.sendMail({
    from, to, subject, text, html,
    ...(replyTo ? { replyTo } : {}),
    ...(attachments && attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, encoding: 'base64', contentType: a.type })) } : {}),
  });
}

/** Twilio is the only SMS provider. null = not configured (messages are only logged). */
function smsProvider() {
  return twClient && TWILIO_FROM() ? 'twilio' : null;
}

async function _sendSmsNow({ to, body }) {
  if (!twClient || !TWILIO_FROM()) {
    logger.info('sendSms fallback (no SMS provider configured):', { to, body });
    return Promise.resolve();
  }

  return twClient.messages.create({ body, from: TWILIO_FROM(), to });
}

async function _sendWhatsappNow({ to, contentSid, variables }) {
  const wa = require('./whatsapp');
  if (!twClient || !wa.enabled()) {
    logger.info('sendWhatsapp fallback (no Twilio WhatsApp sender):', { to, contentSid });
    return Promise.resolve();
  }
  return twClient.messages.create({
    from: wa.asWhatsappAddress(process.env.TWILIO_WHATSAPP_FROM),
    to: wa.asWhatsappAddress(to),
    contentSid,
    contentVariables: JSON.stringify(variables || {}),
  });
}

/**
 * tokens: string | string[] of FCM registration tokens.
 * Returns { successCount, failureCount, invalidTokens } so callers can prune
 * dead tokens from CleanerDeviceToken — a token goes invalid whenever the
 * app is uninstalled, so this list will be non-empty in steady state.
 */
async function _sendPushNow({ tokens, title, body, data }) {
  const tokenList = (Array.isArray(tokens) ? tokens : [tokens]).filter(Boolean);
  // Browser (web push) subscriptions are JSON strings; everything else is an FCM token.
  const webTokens = tokenList.filter(webpush.isWebToken);
  const fcmTokens = tokenList.filter((t) => !webpush.isWebToken(t));

  const total = { successCount: 0, failureCount: 0, invalidTokens: [] };
  const add = (r) => {
    total.successCount += r.successCount;
    total.failureCount += r.failureCount;
    total.invalidTokens.push(...r.invalidTokens);
  };

  if (webTokens.length) {
    try {
      add(await webpush.send(webTokens, { title, body, data }));
    } catch (e) {
      logger.error('web push failed', e);
    }
  }
  if (fcmTokens.length) add(await _sendFcm({ tokenList: fcmTokens, title, body, data }));
  if (!total.successCount && !total.failureCount) {
    logger.info('sendPush fallback (no push provider configured or no tokens):', { title, body, tokenCount: tokenList.length });
  }
  return total;
}

async function _sendFcm({ tokenList, title, body, data }) {
  if (!fcmApp || tokenList.length === 0) return { successCount: 0, failureCount: 0, invalidTokens: [] };

  const admin = require('firebase-admin');
  const message = {
    tokens: tokenList,
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
  };

  const res = await admin.messaging(fcmApp).sendEachForMulticast(message);
  const invalidTokens = [];
  res.responses.forEach((r, i) => {
    if (!r.success && ['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(r.error?.code)) {
      invalidTokens.push(tokenList[i]);
    }
  });
  return { successCount: res.successCount, failureCount: res.failureCount, invalidTokens };
}

async function sendEmail(payload) {
  return enqueueOrSend('email', payload, { attempts: 5 }, _sendEmailNow);
}

async function sendSms(payload) {
  return enqueueOrSend('sms', payload, { attempts: 5 }, _sendSmsNow);
}

async function sendWhatsapp(payload) {
  return enqueueOrSend('whatsapp', payload, { attempts: 5 }, _sendWhatsappNow);
}

async function sendPush(payload) {
  return enqueueOrSend('push', payload, { attempts: 3 }, _sendPushNow);
}

/**
 * True when a mail provider is configured. Without one, sendEmail() only logs
 * and resolves, so callers that tell a user "we emailed them" must check this
 * rather than trust a resolved promise.
 */
function isEmailConfigured() {
  return !!(resend.enabled() || process.env.SENDGRID_API_KEY || SMTP_CONFIGURED);
}

/** True when some SMS provider is configured. */
function isSmsConfigured() {
  return smsProvider() !== null;
}

module.exports = { sendEmail, sendSms, sendWhatsapp, sendPush, isEmailConfigured, isSmsConfigured, smsProvider, _sendEmailNow, _sendSmsNow, _sendWhatsappNow, _sendPushNow };
