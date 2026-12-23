/** The price fields of a payment update, for tests that are not about amounts: worth more than any donation. */
export function paidInFull(currency = 'usd') {
  return { parentPaymentId: null, priceAmount: '1000000000', priceCurrency: currency, payAmount: '1' };
}
