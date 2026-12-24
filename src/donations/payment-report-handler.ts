/**
 * Applies what NOWPayments reports about a payment, whether it called us or was
 * asked: records it, logs the outcome, and fires the donation's alert if earned.
 *
 * Never throws for a report it cannot act on (an unknown order, an outdated
 * status): repeating it would change nothing, so it is logged instead.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.ts';
import type { SignatureVariant } from '../nowpayments/ipn-signature.ts';
import type { PaymentReport } from '../nowpayments/payment-report.ts';
import { donationStatuses, type Donation, type DonationRepository, type DonationStatus } from './donation-repository.ts';
import { reachesAlertThreshold } from './payment-status.ts';
import { shortDonationId } from '../web/request-log.ts';

export type PaymentReportHandler = (
  report: PaymentReport,
  log: FastifyBaseLogger,
  /** Where the report came from; added to every log line. */
  origin: { readonly source: 'callback'; readonly signatureVariant: SignatureVariant } | { readonly source: 'status check' },
) => void;

const knownStatuses = new Set<string>(donationStatuses);
const isPaymentStatus = (status: string): status is DonationStatus => knownStatuses.has(status) && status !== 'created';

export function createPaymentReportHandler(dependencies: {
  readonly config: Pick<Config, 'alertOnStatus' | 'underpaymentTolerancePercent' | 'replay'>;
  readonly donations: Pick<DonationRepository, 'applyPaymentUpdate'>;
  /** Called once per donation, when its payment first reaches the alert threshold. */
  readonly onDonationAlert: (donation: Donation) => void;
  /** Called instead when a status check found the payment too late for an alert. */
  readonly onDonationCredited: (donation: Donation) => void;
}): PaymentReportHandler {
  const { config, donations, onDonationAlert, onDonationCredited } = dependencies;

  return (payload, log, origin) => {
    const logContext = {
      ...origin,
      paymentId: payload.payment_id,
      parentPaymentId: payload.parent_payment_id,
      invoiceId: payload.invoice_id,
      donationId: shortDonationId(payload.order_id),
      status: payload.payment_status,
    };

    if (!isPaymentStatus(payload.payment_status)) {
      log.warn(logContext, 'Ignoring payment report with an unrecognised payment status');
      return;
    }
    // 0, or the payment's own id, is another way of saying it has no parent.
    const parentPaymentId = [null, '0', payload.payment_id].includes(payload.parent_payment_id) ? null : payload.parent_payment_id;
    const orderId = payload.order_id || null;
    if (orderId === null && parentPaymentId === null) {
      // Payments created outside this service, e.g. from the NOWPayments dashboard.
      log.info(logContext, 'Ignoring payment report without an order id');
      return;
    }

    const result = donations.applyPaymentUpdate(
      orderId,
      {
        status: payload.payment_status,
        paymentId: payload.payment_id,
        invoiceId: payload.invoice_id,
        payCurrency: payload.pay_currency ?? null,
        parentPaymentId,
        priceAmount: payload.price_amount,
        priceCurrency: payload.price_currency ?? null,
        payAmount: payload.pay_amount,
        actuallyPaid: payload.actually_paid,
      },
      config.alertOnStatus,
      config.underpaymentTolerancePercent,
      // As old as an alert may be and still show once OBS is back.
      origin.source === 'status check' ? { alertMaxAgeMs: config.replay.donationsMs } : undefined,
    );

    switch (result.outcome) {
      case 'unknown-donation':
        log.warn(logContext, 'Ignoring payment report for an unknown donation');
        break;
      case 'invoice-mismatch':
        log.warn(
          { ...logContext, expectedInvoiceId: result.donation.nowpaymentsInvoiceId },
          'Ignoring payment report whose invoice or payment belongs to another donation',
        );
        break;
      case 'stale':
        log.info(logContext, 'Ignoring outdated payment report');
        break;
      case 'coin-changed':
        log.warn(logContext, 'Ignoring payment report for a payment that changed coin; it cannot be credited here, see the README');
        break;
      case 'repeat-deposit':
        // NOWPayments advises against acting on one automatically (their API docs,
        // "Repeated Deposits and Wrong-Asset Deposits").
        log.warn(logContext, 'Recorded a repeat deposit; it cannot be credited here, see the README');
        break;
      case 'applied':
        log.info(logContext, 'Payment status updated');
        if (!result.donation.creditedMinor && reachesAlertThreshold(result.donation.status, config.alertOnStatus)) {
          log.warn(logContext, 'The payment report does not say how much was received, so nothing is credited yet');
        }
        if (result.creditedTooLateToAlert) {
          log.info(logContext, 'Credited a payment found too late for an alert');
          onDonationCredited(result.donation);
        }
        if (result.alertTriggered) {
          log.info(logContext, 'Donation alert triggered');
          try {
            onDonationAlert(result.donation);
          } catch (error) {
            // The payment is recorded either way; a broken alert channel must not
            // make NOWPayments retry a callback that has already been applied.
            log.error({ ...logContext, err: error }, 'Delivering the donation alert failed');
          }
        }
        break;
    }
  };
}
