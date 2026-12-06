/**
 * Email through Resend (https://resend.com/docs/api-reference/emails/send-email).
 *   RESEND_API_KEY   re_...   (the From address must be on a domain verified in Resend)
 */
const { postJson } = require('./http');

const enabled = () => !!process.env.RESEND_API_KEY;

/** attachments: [{ filename, content (base64), type }] as used everywhere in the app. */
async function sendEmail({ to, from, subject, text, html, replyTo, attachments }) {
  const body = {
    from,
    to: Array.isArray(to) ? to : [to],
    subject,
    ...(text ? { text } : {}),
    ...(html ? { html } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(attachments && attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content })) } : {}),
  };
  // Resend needs html or text; the app always sends text.
  if (!body.text && !body.html) body.text = '';
  return postJson('https://api.resend.com/emails', {
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    body,
    label: 'Resend',
  });
}

module.exports = { enabled, sendEmail };
