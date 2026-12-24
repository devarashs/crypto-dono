/**
 * Asks NOWPayments about payments that may have moved on without us hearing.
 *
 * A callback can be lost while the service is down, and NOWPayments sends none
 * after a payment expires, though money can still reach it (their API docs,
 * "Instant Payments Notifications"). Answers go through the same handler as
 * callbacks, so a payment is credited and alerted by the same rules, once.
 *
 * An invoice for which no callback ever arrived is out of reach: there is no
 * payment id to ask about, and the endpoint that lists payments by invoice needs
 * the NOWPayments account's email and password, which this service does not take.
 */
import type { FastifyBaseLogger } from 'fastify';
import { NowPaymentsApiError, type NowPaymentsClient } from '../nowpayments/nowpayments-client.ts';
import { shortDonationId } from '../web/request-log.ts';
import type { DonationRepository } from './donation-repository.ts';
import type { PaymentReportHandler } from './payment-report-handler.ts';

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;

const runEveryMs = minuteMs;
/** NOWPayments publishes no rate limit, so this keeps well below any likely one. */
const requestsPerRun = 10;
/** The wait between two checks is a quarter of the payment's age, within these. */
const minimumWaitMs = 5 * minuteMs;
const maximumWaitMs = 12 * hourMs;
/** NOWPayments expires an unpaid payment after 7 days; the rest is for late money. */
const giveUpAfterMs = 14 * 24 * hourMs;
const maximumPauseMs = hourMs;

export type PaymentReconciler = {
  start(): void;
  /** Cancels any request under way and waits for it to end. */
  stop(): Promise<void>;
};

export function createPaymentReconciler(dependencies: {
  readonly donations: Pick<DonationRepository, 'listUnsettledPayments' | 'markPaymentChecked'>;
  readonly client: Pick<NowPaymentsClient, 'getPayment'>;
  readonly handleReport: PaymentReportHandler;
  readonly log: FastifyBaseLogger;
}): PaymentReconciler {
  const { donations, client, handleReport, log } = dependencies;
  const stopping = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let currentRun: Promise<void> | undefined;
  let pausedUntil = 0;
  let pauseMs = 0;

  async function checkDuePayments(): Promise<void> {
    const now = Date.now();
    if (now < pausedUntil) return;
    const due = donations
      .listUnsettledPayments(new Date(now - giveUpAfterMs).toISOString())
      .filter((payment) => now >= nextCheckAt(payment))
      .slice(0, requestsPerRun);

    for (const { paymentId, donationPublicId } of due) {
      let report;
      try {
        report = await client.getPayment(paymentId, stopping.signal);
      } catch (error) {
        if (stopping.signal.aborted) return;
        // Even after a refusal, so one payment cannot stay first in line and hold up the rest.
        donations.markPaymentChecked(paymentId);
        if (isAboutThisPaymentOnly(error)) {
          log.warn({ err: error, paymentId }, 'NOWPayments could not say how a payment is doing');
          continue;
        }
        // Refused or unreachable: asking about the next payment would not help.
        pauseMs = Math.min(Math.max(pauseMs * 2, 2 * runEveryMs), maximumPauseMs);
        pausedUntil = Date.now() + pauseMs;
        log.warn({ err: error, pauseMinutes: pauseMs / minuteMs }, 'Could not check payments with NOWPayments; pausing');
        return;
      }
      if (stopping.signal.aborted) return;
      pauseMs = 0;
      donations.markPaymentChecked(paymentId);
      if (report.payment_id !== paymentId || (report.order_id && report.order_id !== donationPublicId)) {
        log.warn({ paymentId, answeredFor: report.payment_id, donationId: shortDonationId(report.order_id) }, 'NOWPayments answered about another payment');
        continue;
      }
      handleReport({ ...report, order_id: donationPublicId }, log, { source: 'status check' });
    }
  }

  function run(): void {
    if (currentRun !== undefined) return;
    currentRun = checkDuePayments()
      .catch((error: unknown) => log.error({ err: error }, 'Checking payments failed'))
      .finally(() => {
        currentRun = undefined;
      });
  }

  return {
    start() {
      timer ??= setInterval(run, runEveryMs).unref();
    },
    async stop() {
      clearInterval(timer);
      stopping.abort();
      await currentRun;
    },
  };
}

function nextCheckAt(payment: { createdAt: string; lastHeardAt: string }): number {
  const lastHeardAt = Date.parse(payment.lastHeardAt);
  const age = lastHeardAt - Date.parse(payment.createdAt);
  return lastHeardAt + Math.min(Math.max(age / 4, minimumWaitMs), maximumWaitMs);
}

/** An unknown id, or an answer that makes no sense: the other payments may be fine. */
function isAboutThisPaymentOnly(error: unknown): boolean {
  if (error instanceof NowPaymentsApiError) return error.statusCode === 400 || error.statusCode === 404;
  return error instanceof Error && (error.name === 'ZodError' || error.name === '$ZodError' || error instanceof SyntaxError);
}
