/**
 * Persistence for donations. The only module that writes SQL against the
 * donations table; everything else goes through these functions.
 */
import { randomBytes } from 'node:crypto';
import { runInTransaction, type Database } from '../database.ts';
import type { PaymentAmounts } from '../nowpayments/received-amount.ts';
import { donorNameKey } from './donor-name-key.ts';
import { createPaymentLedger, paymentValue, summarisePayments, type Payment, type UnsettledPayment } from './payment-ledger.ts';
import { isForwardTransition, type AlertThresholdStatus } from './payment-status.ts';

/** Every status NOWPayments reports, plus `created` for "invoice not yet made". */
export const donationStatuses = [
  'created',
  'waiting',
  'confirming',
  'confirmed',
  'sending',
  'partially_paid',
  'finished',
  'failed',
  'refunded',
  'expired',
] as const;
export type DonationStatus = (typeof donationStatuses)[number];

export type Donation = {
  readonly id: number;
  readonly publicId: string;
  readonly donorName: string;
  readonly message: string;
  /** What the donor asked to give. Use `creditedMinor` for what they gave. */
  readonly amountMinor: number;
  /**
   * What the donation counts for everywhere: the amount received, or
   * `amountMinor` when that is within the underpayment tolerance. `null` until
   * NOWPayments has reported a usable amount.
   */
  readonly creditedMinor: number | null;
  readonly currency: string;
  /** This and the payment fields below describe the payment furthest along. */
  readonly status: DonationStatus;
  readonly nowpaymentsInvoiceId: string | null;
  readonly nowpaymentsPaymentId: string | null;
  readonly payCurrency: string | null;
  readonly actuallyPaid: string | null;
  /** When the alert was triggered; `null` until the payment crossed the threshold. */
  readonly alertTriggeredAt: string | null;
  /** When an overlay reported the alert as shown; `null` while it is pending. */
  readonly alertShownAt: string | null;
  /**
   * Set when a status check, not a callback, made the donation count: `credited`
   * if it was by then too old to alert. Its alert then counts as dealt with.
   */
  readonly recovery: 'alerted' | 'credited' | null;
  /** False when the donor opted out of the public leaderboard. */
  readonly showOnLeaderboard: boolean;
  /** The soundboard sound this donation paid for, as listed then; `null` for a plain donation. */
  readonly sound: PurchasedSound | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type PurchasedSound = { readonly id: string; readonly name: string };

/** The facts NOWPayments reports about one payment. */
export type PaymentUpdate = PaymentAmounts & {
  readonly status: DonationStatus;
  readonly paymentId: string;
  readonly invoiceId: string | null;
  readonly payCurrency: string | null;
  /** Set on a repeat or wrong-asset deposit: the payment it was sent to. */
  readonly parentPaymentId: string | null;
};

export type PaymentUpdateResult =
  | { readonly outcome: 'unknown-donation' }
  /** It names another invoice than this donation's, or a payment of another donation. */
  | { readonly outcome: 'invoice-mismatch'; readonly donation: Donation }
  /** Older than what is recorded for this payment, e.g. a delayed retry. Nothing changed. */
  | { readonly outcome: 'stale'; readonly donation: Donation }
  /** The payment changed coin, so its amounts cannot be compared. Nothing changed. */
  | { readonly outcome: 'coin-changed'; readonly donation: Donation }
  /** Recorded for the streamer to see, but credits nothing. */
  | { readonly outcome: 'repeat-deposit'; readonly donation: Donation }
  | { readonly outcome: 'applied'; readonly donation: Donation; readonly alertTriggered: boolean; readonly creditedTooLateToAlert: boolean };

export type NewDonation = {
  readonly donorName: string;
  readonly message: string;
  readonly amountMinor: number;
  readonly currency: string;
  /** Defaults to true, matching donations made before the leaderboard existed. */
  readonly showOnLeaderboard?: boolean;
  /** Set for a soundboard purchase. */
  readonly sound?: PurchasedSound;
};

type DonationRow = {
  id: number;
  public_id: string;
  donor_name: string;
  message: string;
  amount_minor: number;
  credited_minor: number | null;
  currency: string;
  status: DonationStatus;
  nowpayments_invoice_id: string | null;
  nowpayments_payment_id: string | null;
  pay_currency: string | null;
  actually_paid: string | null;
  alert_triggered_at: string | null;
  alert_shown_at: string | null;
  recovery: 'alerted' | 'credited' | null;
  show_on_leaderboard: number;
  sound_id: string | null;
  sound_name: string | null;
  created_at: string;
  updated_at: string;
};

export type DonationRepository = ReturnType<typeof createDonationRepository>;

/**
 * @param database Open, migrated connection.
 * @param now Clock, injected so tests control timestamps.
 */
export function createDonationRepository(database: Database, now: () => Date = () => new Date()) {
  const insertStatement = database.prepare(`
    INSERT INTO donations (public_id, donor_name, donor_name_key, message, amount_minor, currency,
                           show_on_leaderboard, sound_id, sound_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *
  `);
  const ledger = createPaymentLedger(database);
  const findByPublicIdStatement = database.prepare('SELECT * FROM donations WHERE public_id = ?');
  const findByIdStatement = database.prepare('SELECT * FROM donations WHERE id = ?');
  const applyPaymentStatement = database.prepare(`
    UPDATE donations
    SET status = ?, nowpayments_payment_id = ?, pay_currency = ?, actually_paid = ?, credited_minor = ?,
        alert_triggered_at = COALESCE(alert_triggered_at, ?), alert_shown_at = COALESCE(alert_shown_at, ?),
        recovery = COALESCE(recovery, ?), updated_at = ?
    WHERE public_id = ?
    RETURNING *
  `);
  const listPendingAlertsStatement = database.prepare(`
    SELECT * FROM donations
    WHERE alert_triggered_at IS NOT NULL AND alert_shown_at IS NULL AND alert_triggered_at >= ?
      AND credited_minor > 0 AND status NOT IN ('refunded', 'failed', 'expired')
    ORDER BY alert_triggered_at, id
  `);
  const markAlertShownStatement = database.prepare(`
    UPDATE donations SET alert_shown_at = ?, updated_at = ?
    WHERE public_id = ? AND alert_triggered_at IS NOT NULL AND alert_shown_at IS NULL
    RETURNING *
  `);
  // Keyset pagination on the primary key: stable while new donations arrive, and
  // each page is an index range scan however deep the history goes.
  const listPageStatement = database.prepare(`
    SELECT * FROM donations
    WHERE id < ? AND (? = 0 OR alert_triggered_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM payments WHERE donation_id = donations.id AND parent_payment_id IS NOT NULL
    ))
    ORDER BY id DESC
    LIMIT ?
  `);
  const listOldestFirstStatement = database.prepare('SELECT * FROM donations WHERE id > ? ORDER BY id LIMIT ?');
  const setInvoiceStatement = database.prepare(`
    UPDATE donations SET nowpayments_invoice_id = ?, updated_at = ?
    WHERE public_id = ?
    RETURNING *
  `);

  /**
   * An earlier version of the service, run for a while after this one, updates
   * the donation but not its payments. Brings the payment it wrote about up to date.
   */
  function adoptPaymentFromDonation(donation: Donation): void {
    if (donation.nowpaymentsPaymentId === null || donation.status === 'created') return;
    const known = ledger.find(donation.nowpaymentsPaymentId);
    if (known !== undefined && known.status === donation.status && known.actuallyPaid === donation.actuallyPaid) return;
    if (known !== undefined && known.donationId !== donation.id) return;
    const sameCoin = known === undefined || !coinChanged(known, donation);
    const kept = amountsToKeep(known, { ...(known ?? unknownAmounts), ...(sameCoin && { actuallyPaid: donation.actuallyPaid }) }, donation.currency);
    // The credit on the donation may come from its other payments, and counting
    // it here as well would double it. Unknown is the safe reading then. Repeat
    // deposits never add to it.
    const isOnlyPayment = ledger
      .forDonation(donation.id)
      .every((payment) => payment.paymentId === donation.nowpaymentsPaymentId || payment.parentPaymentId !== null);
    ledger.save({
      paymentId: donation.nowpaymentsPaymentId,
      donationId: donation.id,
      parentPaymentId: known?.parentPaymentId ?? null,
      status: known !== undefined && !isForwardTransition(known.status, donation.status) ? known.status : donation.status,
      payCurrency: known?.payCurrency ?? donation.payCurrency,
      ...kept,
      // The earlier version's figure is the later one.
      carriedMinor: (isOnlyPayment ? donation.creditedMinor : null) ?? kept.carriedMinor,
      createdAt: known?.createdAt ?? donation.updatedAt,
      updatedAt: donation.updatedAt,
    });
  }

  return {
    /**
     * Records a donation before any payment exists, so the donor's name and
     * message are safe even if they abandon checkout.
     *
     * @throws If the row violates a constraint (e.g. a non-positive amount).
     */
    create(donation: NewDonation): Donation {
      const timestamp = now().toISOString();
      const row = insertStatement.get(
        generatePublicId(),
        donation.donorName,
        donorNameKey(donation.donorName),
        donation.message,
        donation.amountMinor,
        donation.currency,
        donation.showOnLeaderboard === false ? 0 : 1,
        donation.sound?.id ?? null,
        donation.sound?.name ?? null,
        timestamp,
        timestamp,
      ) as DonationRow;
      return toDonation(row);
    },

    /** @returns The donation, or `undefined` if no donation has that id. */
    findByPublicId(publicId: string): Donation | undefined {
      const row = findByPublicIdStatement.get(publicId) as DonationRow | undefined;
      return row === undefined ? undefined : toDonation(row);
    },

    /**
     * Records what NOWPayments reports about a payment, works out the donation's
     * state from all its payments, and decides, atomically, whether that triggers
     * the donation's alert.
     *
     * Idempotent: replaying the same IPN, or any IPN after the alert fired,
     * never returns `alertTriggered: true` a second time. Updates that would move
     * that payment's status backwards are ignored.
     *
     * The alert also waits until the amount received is known, and the credited
     * amount follows every later IPN, so it is right whichever status fires it.
     *
     * @param publicId The donation's public id, which NOWPayments echoes as `order_id`.
     *   `null` when it did not; a repeat deposit is then placed by its parent.
     * @param threshold The status from which a payment earns its alert.
     * @param statusCheck Set when NOWPayments was asked rather than called. What it
     *   finds is always credited, but a donation older than this gets no alert: by
     *   then it would only puzzle the stream.
     * @param tolerancePercent How far short a payment may fall and still count in full.
     */
    applyPaymentUpdate(
      publicId: string | null,
      update: PaymentUpdate,
      threshold: AlertThresholdStatus,
      tolerancePercent = 0,
      statusCheck?: { readonly alertMaxAgeMs: number },
    ): PaymentUpdateResult {
      return runInTransaction(database, () => {
        const parent = update.parentPaymentId === null ? undefined : ledger.find(update.parentPaymentId);
        const row = (
          publicId !== null
            ? findByPublicIdStatement.get(publicId)
            : parent !== undefined
              ? findByIdStatement.get(parent.donationId)
              : undefined
        ) as DonationRow | undefined;
        if (row === undefined) return { outcome: 'unknown-donation' } as const;
        const current = toDonation(row);
        adoptPaymentFromDonation(current);
        const known = ledger.find(update.paymentId);
        if (
          (known !== undefined && known.donationId !== current.id) ||
          (current.nowpaymentsInvoiceId !== null &&
            update.invoiceId !== null &&
            current.nowpaymentsInvoiceId !== update.invoiceId)
        ) {
          return { outcome: 'invoice-mismatch', donation: current } as const;
        }
        if (known !== undefined && !isForwardTransition(known.status, update.status)) {
          return { outcome: 'stale', donation: current } as const;
        }
        if (known !== undefined && coinChanged(known, update)) {
          return { outcome: 'coin-changed', donation: current } as const;
        }

        const timestamp = now().toISOString();
        // Once known to be a repeat deposit, always one, even if a report leaves it out.
        const parentPaymentId = update.parentPaymentId ?? known?.parentPaymentId ?? null;
        ledger.save({
          paymentId: update.paymentId,
          donationId: current.id,
          parentPaymentId,
          status: update.status,
          payCurrency: update.payCurrency ?? known?.payCurrency ?? null,
          ...amountsToKeep(known, update, current.currency),
          createdAt: known?.createdAt ?? timestamp,
          updatedAt: timestamp,
        });

        const summary = summarisePayments(current, ledger.forDonation(current.id), threshold, tolerancePercent);
        // A repeat deposit earns nothing, so it must not use up the one alert either.
        const startsToCount =
          parentPaymentId === null && current.alertTriggeredAt === null && (summary.creditedMinor ?? 0) > 0;
        const tooLate =
          statusCheck !== undefined && Date.parse(timestamp) - Date.parse(current.createdAt) >= statusCheck.alertMaxAgeMs;
        const alertTriggered = startsToCount && !tooLate;
        const updatedRow = applyPaymentStatement.get(
          summary.payment?.status ?? 'created',
          summary.payment?.paymentId ?? null,
          summary.payment?.payCurrency ?? null,
          summary.payment?.actuallyPaid ?? null,
          summary.creditedMinor,
          // Also what puts the donation on the boards, so set with or without an alert.
          startsToCount ? timestamp : null,
          startsToCount && tooLate ? timestamp : null,
          startsToCount && statusCheck !== undefined ? (tooLate ? 'credited' : 'alerted') : null,
          timestamp,
          current.publicId,
        ) as DonationRow;
        const donation = toDonation(updatedRow);
        return parentPaymentId === null
          ? ({ outcome: 'applied', donation, alertTriggered, creditedTooLateToAlert: startsToCount && tooLate } as const)
          : ({ outcome: 'repeat-deposit', donation } as const);
      });
    },

    /**
     * Payments worth asking NOWPayments about, longest unheard of first.
     *
     * @param createdSince ISO timestamp; older payments are given up on.
     */
    listUnsettledPayments(createdSince: string): UnsettledPayment[] {
      return ledger.unsettled(createdSince);
    },

    /** Records that NOWPayments was asked about a payment, whatever it answered. */
    markPaymentChecked(paymentId: string): void {
      ledger.markChecked(paymentId, now().toISOString());
    },

    /** The payments made towards a donation, oldest first. */
    listPayments(donationId: number): Payment[] {
      return ledger.forDonation(donationId);
    },

    /**
     * Alerts that were triggered but never reported as shown, oldest first.
     * Leaves out donations since refunded, failed or expired.
     *
     * @param triggeredSince ISO timestamp; older pending alerts are left out so an
     *   overlay opened after a long gap does not replay a backlog of stale alerts.
     */
    listPendingAlerts(triggeredSince: string): Donation[] {
      return (listPendingAlertsStatement.all(triggeredSince) as DonationRow[]).map(toDonation);
    },

    /**
     * Records that an overlay finished showing the alert.
     *
     * @returns True the first time; false if the alert was already marked, was
     *   never triggered, or the id is unknown. Safe to call repeatedly.
     */
    markAlertShown(publicId: string): boolean {
      const timestamp = now().toISOString();
      return markAlertShownStatement.get(timestamp, timestamp, publicId) !== undefined;
    },

    /**
     * One page of donations, newest first.
     *
     * @param options.paidOnly Only donations that triggered an alert, hiding
     *   abandoned checkouts.
     * @param options.beforeId Continue after this row id; omit for the first page.
     * @param options.limit Page size, clamped to 1..100.
     * @returns The page, and the id to pass as `beforeId` for the next one, or
     *   `null` when this is the last page.
     */
    listPage(options: { paidOnly: boolean; beforeId?: number; limit: number }): {
      donations: Donation[];
      nextBeforeId: number | null;
    } {
      const limit = Math.min(Math.max(Math.trunc(options.limit), 1), 100);
      // One extra row tells whether another page exists without a COUNT query.
      const rows = listPageStatement.all(
        options.beforeId ?? Number.MAX_SAFE_INTEGER,
        options.paidOnly ? 1 : 0,
        limit + 1,
      ) as DonationRow[];
      const page = rows.slice(0, limit).map(toDonation);
      return { donations: page, nextBeforeId: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
    },

    /**
     * Every donation in turn, paid or not, for reading the whole history in steps.
     *
     * @param options.afterId The last row id of the previous step; 0 to begin.
     */
    listOldestFirst(options: { afterId: number; limit: number }): Donation[] {
      return (listOldestFirstStatement.all(options.afterId, options.limit) as DonationRow[]).map(toDonation);
    },

    /** @returns The updated donation, or `undefined` if no donation has that id. */
    setInvoiceId(publicId: string, invoiceId: string): Donation | undefined {
      const row = setInvoiceStatement.get(invoiceId, now().toISOString(), publicId) as
        | DonationRow
        | undefined;
      return row === undefined ? undefined : toDonation(row);
    },
  };
}

/**
 * A payment whose coin changed received the wrong asset. Its amount may be
 * measured against a price in the first coin, making a small sum look large.
 */
function coinChanged(known: Payment, update: Pick<PaymentUpdate, 'payCurrency'>): boolean {
  return (
    known.payCurrency !== null &&
    update.payCurrency !== null &&
    known.payCurrency.toLowerCase() !== update.payCurrency.toLowerCase()
  );
}

const unknownAmounts: PaymentAmounts = { priceAmount: null, priceCurrency: null, payAmount: null, actuallyPaid: null };

/** A report with no usable amount, or 0, does not undo what this payment already showed. */
function amountsToKeep(
  known: Payment | undefined,
  update: PaymentAmounts,
  currency: string,
): PaymentAmounts & Pick<Payment, 'carriedMinor'> {
  const reported = paymentValue({ ...update, carriedMinor: null }, currency);
  const keepKnown =
    known !== undefined && paymentValue(known, currency) !== null && (reported === null || reported.numerator === 0n);
  const { priceAmount, priceCurrency, payAmount, actuallyPaid } = keepKnown ? known : update;
  return { priceAmount, priceCurrency, payAmount, actuallyPaid, carriedMinor: keepKnown ? known.carriedMinor : null };
}

/** 128 random bits, URL-safe. Unguessable, so a donation id grants nothing. */
function generatePublicId(): string {
  return randomBytes(16).toString('base64url');
}

function toDonation(row: DonationRow): Donation {
  return {
    id: row.id,
    publicId: row.public_id,
    donorName: row.donor_name,
    message: row.message,
    amountMinor: row.amount_minor,
    creditedMinor: row.credited_minor,
    currency: row.currency,
    status: row.status,
    nowpaymentsInvoiceId: row.nowpayments_invoice_id,
    nowpaymentsPaymentId: row.nowpayments_payment_id,
    payCurrency: row.pay_currency,
    actuallyPaid: row.actually_paid,
    alertTriggeredAt: row.alert_triggered_at,
    alertShownAt: row.alert_shown_at,
    recovery: row.recovery,
    showOnLeaderboard: row.show_on_leaderboard === 1,
    sound: row.sound_id === null || row.sound_name === null ? null : { id: row.sound_id, name: row.sound_name },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
