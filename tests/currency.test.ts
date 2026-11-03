import { describe, expect, it } from 'vitest';
import { convert, needsRate, rateInput, rateRequired, toLkr } from '../src/modules/expense/currency';

describe('currency conversion (rates are LKR per 1 USD)', () => {
  it('converts USD → LKR and LKR → USD, rounded to cents', () => {
    expect(convert('100', 'USD', 'LKR', '300.25').toFixed(2)).toBe('30025.00');
    expect(convert('30000', 'LKR', 'USD', '299.5').toFixed(2)).toBe('100.17');
    expect(convert('1', 'LKR', 'USD', '3').toFixed(2)).toBe('0.33');
  });

  it('needs no rate within one currency', () => {
    expect(convert('12.34', 'USD', 'USD', null).toFixed(2)).toBe('12.34');
    expect(toLkr('500', 'LKR', null).toFixed(2)).toBe('500.00');
    expect(() => convert('1', 'USD', 'LKR', null)).toThrow();
  });

  it('asks for a rate when currencies differ or the request is USD', () => {
    expect(rateRequired('LKR', 'LKR')).toBe(false);
    expect(rateRequired('LKR', 'USD')).toBe(true);
    expect(needsRate('LKR', 'LKR')).toBe(false);
    expect(needsRate('LKR', 'USD')).toBe(true); // LKR top-up / expense paid from a USD account
    expect(needsRate('USD', 'USD')).toBe(true); // fixes the LKR value at the actual rate
    expect(needsRate('USD', 'LKR')).toBe(true);
  });

  it('validates rate input', () => {
    expect(rateInput.safeParse('300.1234').success).toBe(true);
    expect(rateInput.safeParse('300.12345').success).toBe(false);
    expect(rateInput.safeParse('0').success).toBe(false);
    expect(rateInput.safeParse('-1').success).toBe(false);
  });
});
