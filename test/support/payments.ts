/** The amount fields of a payment update for tests that are not about amounts: enough for any donation. */
export function paidInFull(currency = 'usd') {
  return { parentPaymentId: null, received: { amountMinor: Number.MAX_SAFE_INTEGER, currency } };
}
