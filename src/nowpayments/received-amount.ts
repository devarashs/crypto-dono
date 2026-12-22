/**
 * Works out what a payment was worth from the amounts in a NOWPayments IPN.
 *
 * An IPN quotes the price twice, `price_amount` in fiat and `pay_amount` in the
 * donor's coin, and says how much of the coin arrived in `actually_paid`. The
 * received value is therefore price_amount × actually_paid ÷ pay_amount, at the
 * rate the donor was quoted.
 *
 * Two similar fields are not used: `actually_paid_at_fiat` is 0 for a fully paid
 * payment in NOWPayments' own example, and `outcome_amount` is what is left
 * after their fees, in the payout coin.
 * https://documenter.getpostman.com/view/7907941/2s93JusNJt
 */
import { currencyFractionDigits } from '../money.ts';

/** Amounts as decimal text; `null` where the IPN had none or not a usable type. */
export type PaymentAmounts = {
  readonly priceAmount: string | null;
  readonly priceCurrency: string | null;
  readonly payAmount: string | null;
  readonly actuallyPaid: string | null;
};

/**
 * The value received, in minor units, as the exact fraction numerator ÷ denominator.
 * Left unrounded so it can be compared before anything is rounded away.
 */
export type ReceivedAmount = {
  readonly numerator: bigint;
  /** Always above zero. */
  readonly denominator: bigint;
  /** Lower-case ISO 4217 code. */
  readonly currency: string;
};

/**
 * @returns `null` when the amounts are missing, malformed or cannot be a price,
 *   so callers cannot mistake "not known" for a figure.
 */
export function receivedAmount(amounts: PaymentAmounts): ReceivedAmount | null {
  const price = parseDecimal(amounts.priceAmount);
  const due = parseDecimal(amounts.payAmount);
  const paid = parseDecimal(amounts.actuallyPaid);
  if (price === null || due === null || paid === null || due.digits === 0n || amounts.priceCurrency === null) return null;

  let fractionDigits: number;
  try {
    fractionDigits = currencyFractionDigits(amounts.priceCurrency);
  } catch {
    return null;
  }
  const numerator = price.digits * paid.digits * 10n ** BigInt(fractionDigits + due.scale);
  const denominator = due.digits * 10n ** BigInt(price.scale + paid.scale);
  if (numerator / denominator > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { numerator, denominator, currency: amounts.priceCurrency.toLowerCase() };
}

/**
 * Reads "0.0712" or "7.12e-8" (how JavaScript writes small JSON numbers) as
 * digits ÷ 10^scale. Lengths are bounded so no input can demand a huge integer.
 */
function parseDecimal(text: string | null): { digits: bigint; scale: number } | null {
  const match = /^(\d{1,40})(?:\.(\d{1,40}))?(?:e([+-]?\d{1,2}))?$/i.exec(text ?? '');
  if (match === null) return null;
  const fraction = match[2] ?? '';
  const scale = fraction.length - Number(match[3] ?? 0);
  const digits = BigInt((match[1] ?? '') + fraction);
  return scale >= 0 ? { digits, scale } : { digits: digits * 10n ** BigInt(-scale), scale: 0 };
}
