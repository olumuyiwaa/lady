/**
 * Account emails to staff (password reset, email verification, invitations).
 * English, like the dashboard. Each goes out as HTML plus a plain-text part.
 */
const notificationClient = require('./notificationClient');
const { renderEmailHtml } = require('./emailTemplate');
const { emailBrand } = require('./emailBrand');

async function send({ to, subject, text, cta, highlight, businessId, preheader }) {
  const brand = await emailBrand(businessId);
  const html = renderEmailHtml({ text, language: 'en', brand, cta, highlight, preheader: preheader || subject });
  return notificationClient.sendEmail({ to, subject, text, html });
}

const greet = (name) => (name ? `Hi ${name},` : 'Hi,');

function sendPasswordReset({ to, firstName, url, businessId }) {
  return send({
    to,
    businessId,
    subject: 'Reset your password',
    text: `${greet(firstName)}\n\nWe received a request to reset your password. The link below works for 1 hour.\n\nIf you did not ask for this, you can ignore this email. Your password will not change.\n\n${url}`,
    cta: { label: 'Set a new password', url },
    preheader: 'Use this link within the hour to choose a new password.',
  });
}

function sendEmailVerification({ to, firstName, code, minutes, businessId }) {
  return send({
    to,
    businessId,
    subject: `Your verification code: ${code}`,
    text: `${greet(firstName)}\n\nEnter this code to verify your email address. It expires in ${minutes} minutes.\n\n${code}\n\nNever share this code with anyone. We will never ask you for it.`,
    highlight: code,
    preheader: `Your code is ${code}. It expires in ${minutes} minutes.`,
  });
}

async function sendInviteEmail({ to, url, businessId, days }) {
  const { name } = await emailBrand(businessId);
  const where = name || 'Tod Cleaning Services';
  return send({
    to,
    businessId,
    subject: `You have been invited to join ${where}`,
    text: `You have been invited to join ${where}.\n\nSet your password to get started. This link works for ${days} days.\n\n${url}`,
    cta: { label: 'Set up my account', url },
    preheader: `Set your password to join ${where}.`,
  });
}

module.exports = { sendPasswordReset, sendEmailVerification, sendInviteEmail };
