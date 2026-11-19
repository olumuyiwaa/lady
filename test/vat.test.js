const { vatRateFor, splitGross, isBusinessCustomer } = require('../src/lib/vat');

const biz = { vatRateBps: 900, vatRateBusinessBps: 1200 };

describe('BTW rate by customer type', () => {
  test('homes use the home rate, companies the business rate', () => {
    expect(vatRateFor({}, biz, { companyName: null })).toBe(900);
    expect(vatRateFor({}, biz, undefined)).toBe(900);
    expect(vatRateFor({}, biz, { companyName: 'Acme BV' })).toBe(1200);
  });
  test('a blank company name is a home', () => {
    expect(isBusinessCustomer({ companyName: '   ' })).toBe(false);
  });
  test('a service override wins for both', () => {
    expect(vatRateFor({ vatRateBps: 2100 }, biz, { companyName: 'Acme' })).toBe(2100);
    expect(vatRateFor({ vatRateBps: 0 }, biz, null)).toBe(0);
  });
  test('falls back to 9% / 12% when the business has no rates', () => {
    expect(vatRateFor({}, null, null)).toBe(900);
    expect(vatRateFor({}, null, { companyName: 'Acme' })).toBe(1200);
  });
  test('the business can set its own rates', () => {
    expect(vatRateFor({}, { vatRateBps: 2100, vatRateBusinessBps: 2100 }, { companyName: 'X' })).toBe(2100);
  });
  test('VAT is extracted from the gross price, never added', () => {
    expect(splitGross(10900, 900)).toEqual({ netCents: 10000, vatCents: 900, grossCents: 10900, vatRateBps: 900 });
    expect(splitGross(11200, 1200)).toEqual({ netCents: 10000, vatCents: 1200, grossCents: 11200, vatRateBps: 1200 });
  });
});
