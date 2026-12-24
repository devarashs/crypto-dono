/** How much of a requested donation counts, given what arrived. */
import type { ReceivedAmount } from '../nowpayments/received-amount.ts';
import type { Donation, PurchasedSound } from './donation-repository.ts';

/**
 * Credits the amount received. A payment at most `tolerancePercent` short counts
 * in full, so a network fee taken out on the way does not turn $5.00 into $4.97.
 * Never more than was requested; otherwise rounded down, so never more than arrived.
 *
 * @returns `null` when the amount received is not known in the donation's currency.
 */
export function creditFor(
  requested: { readonly amountMinor: number; readonly currency: string },
  received: ReceivedAmount | null,
  tolerancePercent: number,
): number | null {
  if (received === null || received.currency !== requested.currency) return null;
  const countsInFull =
    received.numerator * 100n >= BigInt(requested.amountMinor) * BigInt(100 - tolerancePercent) * received.denominator;
  return countsInFull ? requested.amountMinor : Number(received.numerator / received.denominator);
}

/** Adds up amounts in one currency, exactly; `null` when there are none. */
export function sumReceived(amounts: readonly ReceivedAmount[]): ReceivedAmount | null {
  if (amounts.length === 0) return null;
  return amounts.reduce((total, amount) => ({
    numerator: total.numerator * amount.denominator + amount.numerator * total.denominator,
    denominator: total.denominator * amount.denominator,
    currency: total.currency,
  }));
}

/** The sound this donation bought, or `null` if there was none or it was not paid in full. */
export function purchasedSound(donation: Donation): PurchasedSound | null {
  return (donation.creditedMinor ?? 0) >= donation.amountMinor ? donation.sound : null;
}
