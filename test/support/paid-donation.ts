/**
 * Makes donations the way they really become paid: through NOWPayments' signed
 * webhook. Goes through its own copy of the service, which no overlay is connected
 * to, so the donation is stored as paid and its alert is still to be shown.
 */
import { createHmac } from 'node:crypto';
import { createAlertHub } from '../../src/alerts/alert-hub.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import type { createInMemoryStore } from './in-memory-store.ts';

const ipnSecret = 'ipn-secret-for-paid-donations';

/** @returns The donation's public id. */
export async function paidDonation(store: ReturnType<typeof createInMemoryStore>, donorName: string): Promise<string> {
  const app = buildApp(
    loadConfig({
      PUBLIC_BASE_URL: 'https://dono.example.com',
      NOWPAYMENTS_API_KEY: 'k',
      NOWPAYMENTS_IPN_SECRET: ipnSecret,
      OVERLAY_TOKEN: 'overlay-token-for-tests-0123456789',
      LOG_LEVEL: 'fatal',
    }),
    {
      ...store,
      nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
      alertHub: createAlertHub(),
    },
  );
  const { publicId } = store.donations.create({ donorName, message: '', amountMinor: 500, currency: 'usd' });
  // Keys in alphabetical order, as NOWPayments signs them.
  const payload = JSON.stringify({
    actually_paid: 0.07,
    order_id: publicId,
    pay_amount: 0.07,
    pay_currency: 'ltc',
    payment_id: `payment-${publicId}`,
    payment_status: 'finished',
    price_amount: 5,
    price_currency: 'usd',
  });
  const response = await app.inject({
    method: 'POST',
    url: '/webhooks/nowpayments',
    headers: {
      'content-type': 'application/json',
      'x-nowpayments-sig': createHmac('sha512', ipnSecret).update(payload).digest('hex'),
    },
    payload,
  });
  await app.close();
  if (response.statusCode !== 200) throw new Error(`the payment webhook answered ${response.statusCode}`);
  return publicId;
}
