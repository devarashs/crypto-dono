/**
 * The payments made towards donations, one row per NOWPayments payment id, and
 * what they add up to. The only module that writes SQL against the payments table.
 *
 * An invoice can be paid more than once: the donor switches coin, or sends again
 * to the same address. Each payment moves through its own statuses, and the
 * donation's state is worked out from all of them.
 */
import type { Database } from '../database.ts';
import { receivedAmount, type PaymentAmounts, type ReceivedAmount } from '../nowpayments/received-amount.ts';
import { creditFor, sumReceived } from './credit.ts';
import type { DonationStatus } from './donation-repository.ts';
import { compareProgress, isUnpaidOutcome, reachesAlertThreshold, type AlertThresholdStatus } from './payment-status.ts';

export type Payment = PaymentAmounts & {
  readonly paymentId: string;
  readonly donationId: number;
  /** Set on a repeat or wrong-asset deposit: the payment whose address it was sent to. */
  readonly parentPaymentId: string | null;
  readonly status: DonationStatus;
  readonly payCurrency: string | null;
  /** The credit it had before the ledger existed, used until its amounts are reported. */
  readonly carriedMinor: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type UnsettledPayment = {
  readonly paymentId: string;
  readonly donationPublicId: string;
  readonly createdAt: string;
  /** The last callback or status check. */
  readonly lastHeardAt: string;
};

type PaymentRow = {
  payment_id: string;
  donation_id: number;
  parent_payment_id: string | null;
  status: DonationStatus;
  pay_currency: string | null;
  price_amount: string | null;
  price_currency: string | null;
  pay_amount: string | null;
  actually_paid: string | null;
  carried_minor: number | null;
  created_at: string;
  updated_at: string;
};

export function createPaymentLedger(database: Database) {
  const findStatement = database.prepare('SELECT * FROM payments WHERE payment_id = ?');
  const forDonationStatement = database.prepare('SELECT * FROM payments WHERE donation_id = ? ORDER BY created_at, rowid');
  const saveStatement = database.prepare(`
    INSERT INTO payments (payment_id, donation_id, parent_payment_id, status, pay_currency, price_amount,
                          price_currency, pay_amount, actually_paid, carried_minor, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (payment_id) DO UPDATE SET
      parent_payment_id = excluded.parent_payment_id, status = excluded.status, pay_currency = excluded.pay_currency,
      price_amount = excluded.price_amount, price_currency = excluded.price_currency, pay_amount = excluded.pay_amount,
      actually_paid = excluded.actually_paid, carried_minor = excluded.carried_minor, updated_at = excluded.updated_at
  `);

  // Under way, or expired (money can still come), or paid with no amount reported.
  const unsettledStatement = database.prepare(`
    SELECT payments.payment_id, payments.created_at, donations.public_id,
           MAX(payments.updated_at, COALESCE(payments.checked_at, '')) AS last_heard_at
    FROM payments JOIN donations ON donations.id = payments.donation_id
    WHERE payments.created_at >= ?
      AND (
        payments.status IN ('waiting', 'confirming', 'confirmed', 'sending', 'expired')
        OR (payments.status IN ('partially_paid', 'finished')
            AND payments.carried_minor IS NULL
            AND (payments.pay_amount IS NULL OR payments.actually_paid IS NULL))
      )
    ORDER BY last_heard_at
  `);
  const markCheckedStatement = database.prepare('UPDATE payments SET checked_at = ? WHERE payment_id = ?');

  return {
    /** Payments first seen since then that may change without a callback, longest unheard of first. */
    unsettled(createdSince: string): UnsettledPayment[] {
      const rows = unsettledStatement.all(createdSince) as {
        payment_id: string;
        created_at: string;
        public_id: string;
        last_heard_at: string;
      }[];
      return rows.map((row) => ({
        paymentId: row.payment_id,
        donationPublicId: row.public_id,
        createdAt: row.created_at,
        lastHeardAt: row.last_heard_at,
      }));
    },
    markChecked(paymentId: string, checkedAt: string): void {
      markCheckedStatement.run(checkedAt, paymentId);
    },
    find(paymentId: string): Payment | undefined {
      const row = findStatement.get(paymentId) as PaymentRow | undefined;
      return row === undefined ? undefined : toPayment(row);
    },
    /** Oldest first. */
    forDonation(donationId: number): Payment[] {
      return (forDonationStatement.all(donationId) as PaymentRow[]).map(toPayment);
    },
    /** Inserts the payment, or updates it; its donation and creation time never change. */
    save(payment: Payment): void {
      saveStatement.run(
        payment.paymentId,
        payment.donationId,
        payment.parentPaymentId,
        payment.status,
        payment.payCurrency,
        payment.priceAmount,
        payment.priceCurrency,
        payment.payAmount,
        payment.actuallyPaid,
        payment.carriedMinor,
        payment.createdAt,
        payment.updatedAt,
      );
    },
  };
}

/** The value that arrived with a payment, or `null` when it is not known in `currency`. */
export function paymentValue(payment: PaymentAmounts & Pick<Payment, 'carriedMinor'>, currency: string): ReceivedAmount | null {
  const received = receivedAmount(payment);
  if (received !== null) return received.currency === currency ? received : null;
  return payment.carriedMinor === null ? null : { numerator: BigInt(payment.carriedMinor), denominator: 1n, currency };
}

/**
 * What a donation's payments amount to.
 *
 * Credited is the sum of the payments far enough along to alert, never more than
 * was requested. Repeat deposits are left out: they are valued at the rate of
 * the day and NOWPayments may call one "finished" at any size, so the streamer
 * decides about those.
 *
 * @returns `payment` is the one that describes the donation: the furthest along
 *   that counts, else one still under way, else one that came to nothing.
 */
export function summarisePayments(
  requested: { readonly amountMinor: number; readonly currency: string },
  payments: readonly Payment[],
  threshold: AlertThresholdStatus,
  tolerancePercent: number,
): { payment: Payment | undefined; creditedMinor: number | null } {
  const counts = (payment: Payment) => reachesAlertThreshold(payment.status, threshold);
  const standing = (payment: Payment) => (counts(payment) ? 2 : isUnpaidOutcome(payment.status) ? 0 : 1);
  const own = payments.filter((payment) => payment.parentPaymentId === null);
  // The sort is stable, so the earliest payment wins a tie.
  const [payment] = own.toSorted(
    (first, second) => standing(second) - standing(first) || compareProgress(second.status, first.status),
  );
  const values = own.filter(counts).flatMap((candidate) => paymentValue(candidate, requested.currency) ?? []);
  return { payment, creditedMinor: creditFor(requested, sumReceived(values), tolerancePercent) };
}

function toPayment(row: PaymentRow): Payment {
  return {
    paymentId: row.payment_id,
    donationId: row.donation_id,
    parentPaymentId: row.parent_payment_id,
    status: row.status,
    payCurrency: row.pay_currency,
    priceAmount: row.price_amount,
    priceCurrency: row.price_currency,
    payAmount: row.pay_amount,
    actuallyPaid: row.actually_paid,
    carriedMinor: row.carried_minor,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
