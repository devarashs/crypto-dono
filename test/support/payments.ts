/** The amount received in a payment update, for tests that are not about amounts: enough for any donation. */
export function paidInFull(currency = 'usd') {
  return { received: { numerator: BigInt(Number.MAX_SAFE_INTEGER), denominator: 1n, currency } };
}
