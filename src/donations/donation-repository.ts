/**
 * Persistence for donations. The only module that writes SQL against the
 * donations table; everything else goes through these functions.
 */
import { randomBytes } from 'node:crypto';
import { runInTransaction, type Database } from '../database.ts';
import type { ReceivedAmount } from '../nowpayments/received-amount.ts';
import { creditFor } from './credit.ts';
import { donorNameKey } from './donor-name-key.ts';
import { isForwardTransition, isUnpaidOutcome, reachesAlertThreshold, type AlertThresholdStatus } from './payment-status.ts';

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
  readonly status: DonationStatus;
  readonly nowpaymentsInvoiceId: string | null;
  readonly nowpaymentsPaymentId: string | null;
  readonly payCurrency: string | null;
  readonly actuallyPaid: string | null;
  /** When the alert was triggered; `null` until the payment crossed the threshold. */
  readonly alertTriggeredAt: string | null;
  /** When an overlay reported the alert as shown; `null` while it is pending. */
  readonly alertShownAt: string | null;
  /** False when the donor opted out of the public leaderboard. */
  readonly showOnLeaderboard: boolean;
  /** The soundboard sound this donation paid for, as listed then; `null` for a plain donation. */
  readonly sound: PurchasedSound | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type PurchasedSound = { readonly id: string; readonly name: string };

/** The payment facts carried by one NOWPayments IPN. */
export type PaymentUpdate = {
  readonly status: DonationStatus;
  readonly paymentId: string;
  readonly invoiceId: string | null;
  readonly payCurrency: string | null;
  readonly actuallyPaid: string | null;
  /** Set on a repeat or wrong-asset deposit: the payment it was sent to. */
  readonly parentPaymentId: string | null;
  /** The value that arrived, or `null` when the IPN did not say. */
  readonly received: ReceivedAmount | null;
};

export type PaymentUpdateResult =
  | { readonly outcome: 'unknown-donation' }
  /** The IPN names a different invoice than the one this donation created. */
  | { readonly outcome: 'invoice-mismatch'; readonly donation: Donation }
  /** Older than what is already recorded, e.g. a delayed retry. Nothing changed. */
  | { readonly outcome: 'stale'; readonly donation: Donation }
  /**
   * About a second payment that cannot replace the one recorded: it is worth
   * less, came to nothing, or arrived in another coin so its amounts cannot be
   * compared. Nothing changed. A row holds one payment, so they are not added up.
   */
  | { readonly outcome: 'other-payment'; readonly donation: Donation }
  | { readonly outcome: 'applied'; readonly donation: Donation; readonly alertTriggered: boolean };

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
  const findByPublicIdStatement = database.prepare('SELECT * FROM donations WHERE public_id = ?');
  const applyPaymentStatement = database.prepare(`
    UPDATE donations
    SET status = ?, nowpayments_payment_id = ?, pay_currency = ?, actually_paid = ?, credited_minor = ?,
        alert_triggered_at = COALESCE(alert_triggered_at, ?), updated_at = ?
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
    WHERE id < ? AND (? = 0 OR alert_triggered_at IS NOT NULL)
    ORDER BY id DESC
    LIMIT ?
  `);
  const setInvoiceStatement = database.prepare(`
    UPDATE donations SET nowpayments_invoice_id = ?, updated_at = ?
    WHERE public_id = ?
    RETURNING *
  `);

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
     * Records a payment status change and decides, atomically, whether it
     * triggers the donation's alert.
     *
     * Idempotent: replaying the same IPN, or any IPN after the alert fired,
     * never returns `alertTriggered: true` a second time. Updates that would move
     * the status backwards are ignored.
     *
     * The alert also waits until the amount received is known, and the credited
     * amount follows every later IPN, so it is right whichever status fires it.
     *
     * @param publicId The donation's public id, which NOWPayments echoes as `order_id`.
     * @param threshold The status from which a payment earns its alert.
     * @param tolerancePercent How far short a payment may fall and still count in full.
     */
    applyPaymentUpdate(
      publicId: string,
      update: PaymentUpdate,
      threshold: AlertThresholdStatus,
      tolerancePercent = 0,
    ): PaymentUpdateResult {
      return runInTransaction(database, () => {
        const row = findByPublicIdStatement.get(publicId) as DonationRow | undefined;
        if (row === undefined) return { outcome: 'unknown-donation' } as const;
        const current = toDonation(row);
        if (
          current.nowpaymentsInvoiceId !== null &&
          update.invoiceId !== null &&
          current.nowpaymentsInvoiceId !== update.invoiceId
        ) {
          return { outcome: 'invoice-mismatch', donation: current } as const;
        }
        if (!isForwardTransition(current.status, update.status)) {
          return { outcome: 'stale', donation: current } as const;
        }

        const samePayment = current.nowpaymentsPaymentId === update.paymentId;
        const reportedCredit = creditFor(current, update.received, tolerancePercent);
        if (!canReplacePayment(current, update, reportedCredit ?? 0)) {
          return { outcome: 'other-payment', donation: current } as const;
        }
        // An IPN without usable amounts does not undo what this payment already showed.
        const credited = reportedCredit ?? (samePayment ? current.creditedMinor : null);

        const timestamp = now().toISOString();
        const alertTriggered =
          current.alertTriggeredAt === null &&
          reachesAlertThreshold(update.status, threshold) &&
          credited !== null &&
          credited > 0;
        const updatedRow = applyPaymentStatement.get(
          update.status,
          update.paymentId,
          update.payCurrency ?? (samePayment ? current.payCurrency : null),
          update.actuallyPaid,
          credited,
          alertTriggered ? timestamp : null,
          timestamp,
          publicId,
        ) as DonationRow;
        return { outcome: 'applied', donation: toDonation(updatedRow), alertTriggered } as const;
      });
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

    /** @returns The updated donation, or `undefined` if no donation has that id. */
    setInvoiceId(publicId: string, invoiceId: string): Donation | undefined {
      const row = setInvoiceStatement.get(invoiceId, now().toISOString(), publicId) as
        | DonationRow
        | undefined;
      return row === undefined ? undefined : toDonation(row);
    },
  };
}

/** Whether an update may overwrite the payment recorded on the donation. */
function canReplacePayment(current: Donation, update: PaymentUpdate, credit: number): boolean {
  const samePayment = current.nowpaymentsPaymentId === update.paymentId;
  const isRepeatDeposit = update.parentPaymentId !== null && !samePayment;
  if (isRepeatDeposit && update.parentPaymentId !== current.nowpaymentsPaymentId) return false;
  // A wrong-asset deposit: its coin amount may be measured against a price in
  // the original coin, which would make a small sum look like a large one.
  if (samePayment || isRepeatDeposit) {
    const known = current.payCurrency?.toLowerCase();
    const reported = update.payCurrency?.toLowerCase();
    const bothKnown = known !== undefined && reported !== undefined;
    if (bothKnown ? known !== reported : isRepeatDeposit) return false;
  }
  if (samePayment || (current.creditedMinor ?? 0) === 0 || isUnpaidOutcome(current.status)) return true;
  return !isUnpaidOutcome(update.status) && credit >= (current.creditedMinor ?? 0);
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
    showOnLeaderboard: row.show_on_leaderboard === 1,
    sound: row.sound_id === null || row.sound_name === null ? null : { id: row.sound_id, name: row.sound_name },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
