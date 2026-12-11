/**
 * Branded HTML for transactional email.
 *
 * Every message in the app is written once as plain text (messages.js). This
 * turns that text into a proper email: business header, readable paragraphs, one
 * clear button for the main link, an optional highlighted code, and a footer.
 * The plain-text part is still sent alongside it.
 *
 * Table layout with inline styles only: that is what Outlook, Gmail and Apple
 * Mail all render the same way. All text is escaped before it goes into HTML.
 */
const DEFAULT_COLOR = '#1f3f7a';

const COPY = {
  nl: { automated: 'Dit is een automatisch bericht. Antwoorden op deze e-mail worden niet gelezen.', trouble: 'Werkt de knop niet? Kopieer dan deze link in je browser:' },
  en: { automated: 'This is an automated message. Replies to this email are not read.', trouble: "If the button doesn't work, copy this link into your browser:" },
};

/** Button text per message; `link`/`url` in the variables becomes the button. */
const CTA_LABELS = {
  bookingConfirmed: { nl: 'Boeking beheren', en: 'Manage booking' },
  reviewRequest: { nl: 'Review schrijven', en: 'Leave a review' },
  paymentLink: { nl: 'Nu betalen', en: 'Pay now' },
  invoiceIssued: { nl: 'Naar mijn portaal', en: 'Open my portal' },
  creditNoteIssued: { nl: 'Naar mijn portaal', en: 'Open my portal' },
  passwordReset: { nl: 'Wachtwoord instellen', en: 'Set password' },
  invite: { nl: 'Account activeren', en: 'Set up my account' },
};

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Only http(s) links become clickable; anything else stays text. */
function safeUrl(u) {
  return /^https?:\/\/[^\s<>"']+$/i.test(String(u || '')) ? String(u) : null;
}

function safeColor(c) {
  return /^#[0-9a-f]{6}$/i.test(String(c || '')) ? String(c) : DEFAULT_COLOR;
}

/** Black or white text, whichever reads on the brand colour. */
function contrastOn(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? '#111827' : '#ffffff';
}

function linkify(escaped) {
  return escaped.replace(/https?:\/\/[^\s<]+/g, (m) => {
    const url = m.replace(/[.,;:!?)]+$/, '');
    const tail = m.slice(url.length);
    return `<a href="${url}" style="color:inherit;text-decoration:underline;">${url}</a>${tail}`;
  });
}

/** The sentence without the raw button link ("…: https://x" becomes "…."). */
function withoutLink(text, url) {
  if (!url) return text;
  const esc = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`\\s*:?\\s*${esc}`, 'g'), (m) => (m.trim().startsWith(':') ? '.' : '')).replace(/\.\./g, '.');
}

/**
 * @param {object} o
 * @param {string} o.text           the message body (plain text, blank line = new paragraph)
 * @param {string} [o.language]     'nl' | 'en'
 * @param {{name?:string, logoUrl?:string, color?:string}} [o.brand]
 * @param {{label:string, url:string}} [o.cta]
 * @param {string} [o.highlight]    a code shown large (verification and access codes)
 * @param {string} [o.heading]
 * @param {string} [o.preheader]    the preview line inbox lists show
 */
function renderEmailHtml({ text, language = 'nl', brand = {}, cta, highlight, heading, preheader }) {
  const copy = COPY[language] || COPY.nl;
  const color = safeColor(brand.color);
  const onColor = contrastOn(color);
  const name = brand.name || 'Tod Cleaning Services';
  const ctaUrl = cta && safeUrl(cta.url);
  const body = ctaUrl ? withoutLink(String(text || ''), ctaUrl) : String(text || '');

  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:#1f2937;">${linkify(escapeHtml(p)).replace(/\n/g, '<br>')}</p>`)
    .join('');

  const logo = safeUrl(brand.logoUrl)
    ? `<img src="${escapeHtml(brand.logoUrl)}" alt="${escapeHtml(name)}" height="36" style="display:block;border:0;height:36px;max-width:200px;">`
    : `<span style="font-size:20px;font-weight:700;color:${onColor};">${escapeHtml(name)}</span>`;

  const code = highlight
    ? `<div style="margin:8px 0 20px;padding:16px;border-radius:12px;background:#f3f4f6;text-align:center;font:700 30px/1 'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:8px;color:#111827;">${escapeHtml(highlight)}</div>`
    : '';

  const button = ctaUrl
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:8px 0 20px;"><tr><td style="border-radius:10px;background:${color};">
         <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:600;color:${onColor};text-decoration:none;border-radius:10px;">${escapeHtml(cta.label)}</a>
       </td></tr></table>
       <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#6b7280;">${escapeHtml(copy.trouble)}<br><a href="${escapeHtml(ctaUrl)}" style="color:#6b7280;word-break:break-all;">${escapeHtml(ctaUrl)}</a></p>`
    : '';

  return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(name)}</title></head>
<body style="margin:0;padding:0;background:#f4f6f9;">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>` : ''}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f9;"><tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <tr><td style="background:${color};padding:20px 28px;">${logo}</td></tr>
    <tr><td style="padding:28px 28px 12px;">
      ${heading ? `<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#111827;">${escapeHtml(heading)}</h1>` : ''}
      ${paragraphs}${code}${button}
    </td></tr>
    <tr><td style="padding:16px 28px 24px;border-top:1px solid #eef0f3;font-size:12px;line-height:1.5;color:#9ca3af;">
      ${escapeHtml(name)}<br>${escapeHtml(copy.automated)}
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

module.exports = { renderEmailHtml, CTA_LABELS, escapeHtml, safeColor, safeUrl, withoutLink, DEFAULT_COLOR };
