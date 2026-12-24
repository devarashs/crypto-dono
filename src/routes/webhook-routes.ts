/**
 * NOWPayments IPN endpoint: POST /webhooks/nowpayments.
 *
 * Every response is deliberate about retries. NOWPayments resends a callback
 * that does not get a success response, so anything we will never be able to
 * act on (an unknown order, an outdated status) is answered 200 and logged,
 * while a bad signature is refused outright.
 */
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { PaymentReportHandler } from '../donations/payment-report-handler.ts';
import { verifyIpnSignature } from '../nowpayments/ipn-signature.ts';
import { paymentReportSchema } from '../nowpayments/payment-report.ts';
import { nowPaymentsWebhookPath } from './donation-routes.ts';

export type WebhookRouteDependencies = {
  readonly config: Config;
  readonly handleReport: PaymentReportHandler;
};

export function registerWebhookRoutes(app: FastifyInstance, dependencies: WebhookRouteDependencies): void {
  const { config, handleReport } = dependencies;

  // The signature covers the body as NOWPayments serialised it, so the route
  // needs the raw text. Scoped to this plugin; other routes parse JSON normally.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    done(null, body);
  });

  app.post(nowPaymentsWebhookPath, async (request, reply) => {
    const rawBody = typeof request.body === 'string' ? request.body : '';
    const signatureHeader = request.headers['x-nowpayments-sig'];
    const signatureVariant = verifyIpnSignature(
      rawBody,
      typeof signatureHeader === 'string' ? signatureHeader : undefined,
      config.nowPayments.ipnSecret,
    );
    if (signatureVariant === undefined) {
      // Nothing from the body is logged: it is unauthenticated input.
      request.log.warn('Rejected NOWPayments IPN with a missing or invalid signature');
      return reply.code(401).send({ error: 'invalid signature' });
    }

    const parsed = paymentReportSchema.safeParse(JSON.parse(rawBody));
    if (!parsed.success) {
      request.log.error({ issues: parsed.error.issues }, 'Signed IPN did not have the expected shape');
      return reply.code(400).send({ error: 'unexpected payload' });
    }
    handleReport(parsed.data, request.log, { source: 'callback', signatureVariant });
    return reply.code(200).send({ ok: true });
  });
}
