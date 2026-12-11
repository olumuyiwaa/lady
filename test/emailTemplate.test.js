jest.mock('../src/config/database', () => ({ business: { findUnique: jest.fn() } }));
jest.mock('../src/config/storage', () => ({ getPublicUrl: (k) => `https://cdn.test/${k}` }));
const { renderEmailHtml, withoutLink, safeColor } = require('../src/lib/emailTemplate');
const prisma = require('../src/config/database');
const { emailBrand, _clear } = require('../src/lib/emailBrand');

describe('renderEmailHtml', () => {
  test('escapes everything that came from users', () => {
    const html = renderEmailHtml({ text: 'Hi <script>alert(1)</script> & "co"', brand: { name: '<b>Evil</b>' } });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Evil</b>');
    expect(html).toContain('&lt;script&gt;');
  });
  test('turns the main link into a button and drops the raw link from the sentence', () => {
    const html = renderEmailHtml({ text: 'Hi Anna, confirmed. Manage your booking: https://x.nl/b/1', cta: { label: 'Manage booking', url: 'https://x.nl/b/1' } });
    expect(html).toContain('>Manage booking</a>');
    expect(html).toContain('Manage your booking.');
    expect(html.match(/https:\/\/x\.nl\/b\/1/g).length).toBe(3); // button href, fallback link text and href
  });
  test('ignores non-http links and bad colours', () => {
    const html = renderEmailHtml({ text: 'x', cta: { label: 'Go', url: 'javascript:alert(1)' }, brand: { color: 'red;background:url(x)' } });
    expect(html).not.toContain('javascript:');
    expect(html).toContain('#1f3f7a');
    expect(safeColor('#12ab34')).toBe('#12ab34');
  });
  test('splits paragraphs, shows a code, and uses readable text on light brand colours', () => {
    const html = renderEmailHtml({ text: 'One\n\nTwo\nlines', highlight: '123456', brand: { color: '#ffee00', name: 'Shine' } });
    expect((html.match(/<p /g) || []).length).toBe(2);
    expect(html).toContain('Two<br>lines');
    expect(html).toContain('>123456<');
    expect(html).toContain('color:#111827;">Shine');
  });
  test('footer follows the language', () => {
    expect(renderEmailHtml({ text: 'x', language: 'nl' })).toContain('automatisch bericht');
    expect(renderEmailHtml({ text: 'x', language: 'en' })).toContain('automated message');
  });
  test('withoutLink leaves text without the link alone', () => {
    expect(withoutLink('No link here', 'https://a.nl')).toBe('No link here');
  });
});

describe('emailBrand', () => {
  beforeEach(() => { _clear(); prisma.business.findUnique.mockReset(); });
  test('looks the business up once and resolves the logo', async () => {
    prisma.business.findUnique.mockResolvedValue({ name: 'Tod', branding: { logoKey: 'l.png', primaryColor: '#123456' } });
    expect(await emailBrand('b1')).toEqual({ name: 'Tod', logoUrl: 'https://cdn.test/l.png', color: '#123456' });
    await emailBrand('b1');
    expect(prisma.business.findUnique).toHaveBeenCalledTimes(1);
  });
  test('never throws', async () => {
    prisma.business.findUnique.mockRejectedValue(new Error('db down'));
    expect(await emailBrand('b2')).toEqual({});
    expect(await emailBrand(undefined)).toEqual({});
  });
});
