import { describe, expect, it } from 'vitest';
import { creditFor } from '../src/donations/credit.ts';
import { receivedAmount, type PaymentAmounts } from '../src/nowpayments/received-amount.ts';

const full: PaymentAmounts = { priceAmount: '5', priceCurrency: 'usd', payAmount: '0.0712', actuallyPaid: '0.0712' };

describe('receivedAmount', () => {
  it.each<[string, Partial<PaymentAmounts>, number]>([
    ['paid exactly', {}, 500],
    ['half paid', { actuallyPaid: '0.0356' }, 250],
    ['overpaid', { actuallyPaid: '0.1424' }, 1000],
    ['nothing paid', { actuallyPaid: '0' }, 0],
    ['a fraction of a cent', { payAmount: '3', actuallyPaid: '1.9999999' }, 333],
    // 0.29 × 100 is 28.999999999999996 in floating point.
    ['a price floats get wrong', { priceAmount: '0.29', payAmount: '1', actuallyPaid: '1' }, 29],
    ['18-decimal token amounts', { payAmount: '1.000000000000000001', actuallyPaid: '1.000000000000000000' }, 499],
    ['exponents, as JavaScript prints small numbers', { payAmount: '2e-7', actuallyPaid: '1e-7' }, 250],
    ['positive exponents', { payAmount: '1e+21', actuallyPaid: '5e20' }, 250],
    ['a zero-decimal currency', { priceAmount: '500', priceCurrency: 'JPY', actuallyPaid: '0.0356' }, 250],
  ])('%s', (_label, overrides, amountMinor) => {
    const received = receivedAmount({ ...full, ...overrides })!;
    expect(Number(received.numerator / received.denominator)).toBe(amountMinor);
  });

  it.each<[string, Partial<PaymentAmounts>]>([
    ['no price', { priceAmount: null }],
    ['no price currency', { priceCurrency: null }],
    ['a malformed currency', { priceCurrency: 'usdttrc20' }],
    ['no amount due', { payAmount: null }],
    ['a zero amount due', { payAmount: '0' }],
    ['no amount paid', { actuallyPaid: null }],
    ['a negative amount', { actuallyPaid: '-1' }],
    ['text', { actuallyPaid: 'lots' }],
    ['an empty string', { actuallyPaid: '' }],
    ['a decimal comma', { actuallyPaid: '0,0712' }],
    ['an absurd exponent', { actuallyPaid: '1e999999999' }],
    ['a figure beyond safe integers', { actuallyPaid: '1e90' }],
  ])('is unknown with %s', (_label, overrides) => {
    expect(receivedAmount({ ...full, ...overrides })).toBeNull();
  });
});

describe('creditFor', () => {
  const requested = { amountMinor: 10_000, currency: 'usd' };
  const usd = (amountMinor: number) => ({ numerator: BigInt(amountMinor), denominator: 1n, currency: 'usd' });

  it.each([
    [10_000, 5, 10_000],
    [9_500, 5, 10_000],
    [9_499, 5, 9_499],
    [9_999, 0, 9_999],
    [0, 5, 0],
    [25_000, 5, 10_000],
  ])('received %i with %i%% tolerance credits %i', (received, tolerance, credited) => {
    expect(creditFor(requested, usd(received), tolerance)).toBe(credited);
  });

  it('compares before rounding, and rounds what it credits down', () => {
    // 95% of 101 cents is 95.95 cents.
    const requestedOdd = { amountMinor: 101, currency: 'usd' };
    expect(creditFor(requestedOdd, { numerator: 9_595n, denominator: 100n, currency: 'usd' }, 5)).toBe(101);
    expect(creditFor(requestedOdd, { numerator: 9_594n, denominator: 100n, currency: 'usd' }, 5)).toBe(95);
  });

  it('is unknown without an amount, or in another currency', () => {
    expect(creditFor(requested, null, 5)).toBeNull();
    expect(creditFor(requested, { ...usd(10_000), currency: 'jpy' }, 5)).toBeNull();
  });
});
