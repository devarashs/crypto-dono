/**
 * What a donation counts for, end to end: signed IPNs in; alerts, boards, the
 * dashboard and the admin page out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAlertHub, type OverlayAlert } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { activityFromDonation } from '../src/dashboard/activity.ts';
import type { NewDonation } from '../src/donations/donation-repository.ts';
import { canonicalForms, signCanonicalBody } from '../src/nowpayments/ipn-signature.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';

const ipnSecret = 'ipn-secret-for-tests';
const adminPassword = 'correct horse battery';
const thresholds = ['confirming', 'confirmed', 'finished'] as const;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** A $100 donation costing 2 LTC, so 1 LTC is worth $50. */
function start(environment: Record<string, string> = {}, donation: Partial<NewDonation> = {}) {
  const config = loadConfig({
    PUBLIC_BASE_URL: 'https://dono.example.com',
    NOWPAYMENTS_API_KEY: 'k',
    NOWPAYMENTS_IPN_SECRET: ipnSecret,
    OVERLAY_TOKEN: 'overlay-token-for-tests-0123456789',
    ADMIN_PASSWORD: adminPassword,
    LOG_LEVEL: 'fatal',
    TTS_URL: 'http://piper:5000',
    ...environment,
  });
  const store = createInMemoryStore();
  const alertHub = createAlertHub();
  const alerts: OverlayAlert[] = [];
  alertHub.subscribe((alert) => alerts.push(alert));
  const server = buildApp(config, {
    ...store,
    alertHub,
    nowPayments: { createInvoice: vi.fn() },
    alertSpeech: { prepare: vi.fn(), get: vi.fn() } as never,
    adminSessionSecret: 'a'.repeat(64),
  });
  app = server;
  const { publicId } = store.donations.create({
    donorName: 'Ann',
    message: 'gg',
    amountMinor: 10_000,
    currency: 'usd',
    ...donation,
  });

  async function ipn(status: string, actuallyPaid: unknown, overrides: Record<string, unknown> = {}) {
    const body = {
      payment_id: 1,
      parent_payment_id: null,
      invoice_id: 9,
      order_id: publicId,
      payment_status: status,
      price_amount: 100,
      price_currency: 'usd',
      pay_amount: 2,
      pay_currency: 'ltc',
      actually_paid: actuallyPaid,
      actually_paid_at_fiat: 0,
      ...overrides,
    };
    const [, canonical] = canonicalForms(body)[0]!;
    const response = await server.inject({
      method: 'POST',
      url: '/webhooks/nowpayments',
      headers: { 'content-type': 'application/json', 'x-nowpayments-sig': signCanonicalBody(canonical, ipnSecret) },
      payload: JSON.stringify(body),
    });
    expect(response.statusCode).toBe(200);
  }

  async function adminPage(): Promise<string> {
    const login = await server.inject({
      method: 'POST',
      url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ password: adminPassword }).toString(),
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    return (await server.inject({ method: 'GET', url: '/admin', headers: { cookie } })).body;
  }

  return {
    alerts,
    ipn,
    adminPage,
    donation: () => store.donations.findByPublicId(publicId)!,
    pending: () => store.donations.listPendingAlerts('2000-01-01'),
    /** The donation's amount on each public list; empty when it is not listed. */
    boards: () => ({
      top: store.leaderboard.topDonors('usd', 10).map((row) => row.totalMinor),
      recent: store.leaderboard.recent('usd', 10).map((row) => row.amountMinor),
      biggest: store.leaderboard.biggest('usd', 10).map((row) => row.amountMinor),
    }),
  };
}
const listedAt = (amountMinor: number) => ({ top: [amountMinor], recent: [amountMinor], biggest: [amountMinor] });
const notListed = { top: [], recent: [], biggest: [] };

describe('an underpaid donation', () => {
  for (const threshold of thresholds) {
    for (const status of ['confirming', 'confirmed', 'sending', 'partially_paid', 'finished']) {
      it(`counts for what arrived when ${status} comes first, alerting from ${threshold}`, async () => {
        const context = start({ ALERT_ON_STATUS: threshold });
        await context.ipn(status, 0.02);
        const order = ['confirming', 'confirmed', 'sending', 'finished'];
        const alerts = status === 'partially_paid' || order.indexOf(status) >= order.indexOf(threshold);
        expect(context.alerts.map((alert) => alert.amount)).toEqual(alerts ? ['$1.00'] : []);
        expect(context.boards()).toEqual(alerts ? listedAt(100) : notListed);
      });
    }

    it.each([
      [['waiting', 'confirming', 'confirmed', 'sending', 'partially_paid']],
      [['waiting', 'sending', 'partially_paid', 'finished']],
      [['partially_paid', 'confirmed', 'confirming']],
      [['finished', 'partially_paid', 'waiting']],
    ])(`alerts once at the received amount through %j, from ${threshold}`, async (statuses) => {
      const context = start({ ALERT_ON_STATUS: threshold });
      for (const status of statuses) await context.ipn(status, status === 'waiting' ? 0 : 0.02);
      expect(context.alerts.map((alert) => alert.amount)).toEqual(['$1.00']);
      expect(context.boards()).toEqual(listedAt(100));
    });
  }

  it('is held to the message and speech minimums by what arrived', async () => {
    const context = start({ MESSAGE_MIN_AMOUNT: '50', TTS_MIN_AMOUNT: '50' });
    await context.ipn('confirmed', 0.02);
    expect(context.alerts).toMatchObject([{ message: '', speak: false }]);
  });

  it('keeps its message and speech when what arrived reaches the minimums', async () => {
    const context = start({ MESSAGE_MIN_AMOUNT: '50', TTS_MIN_AMOUNT: '50' });
    await context.ipn('confirmed', 1);
    expect(context.alerts).toMatchObject([{ amount: '$50.00', message: 'gg', speak: true }]);
  });

  it('does not play a sound that was not paid for in full', async () => {
    const context = start({}, { message: '', sound: { id: 'airhorn', name: 'Air horn' } });
    await context.ipn('confirmed', 0.02);
    expect(context.alerts).toHaveLength(1);
    expect(context.alerts[0]).toMatchObject({ amount: '$1.00' });
    expect(context.alerts[0]).not.toHaveProperty('kind');
    expect(activityFromDonation(context.donation())).toMatchObject({
      source: 'donation',
      headline: [{ text: 'Ann donated ' }, { text: '$1.00' }],
    });
  });

  it('shows both amounts to the streamer', async () => {
    const context = start();
    await context.ipn('partially_paid', 0.02);
    const page = await context.adminPage();
    expect(page).toContain('<span class="amount">$1.00</span>');
    expect(page).toContain('Asked for $100.00');
  });
});

describe('a donation paid in full, or nearly', () => {
  it.each([2, 1.9, 3])('counts in full with %d of 2 LTC received', async (paid) => {
    const context = start({}, { message: '', sound: { id: 'airhorn', name: 'Air horn' } });
    await context.ipn('confirmed', paid);
    expect(context.alerts).toMatchObject([{ amount: '$100.00', kind: 'sound' }]);
    expect(context.boards()).toEqual(listedAt(10_000));
  });

  it('accepts a shortfall of exactly the tolerance on an amount that does not divide evenly', async () => {
    const context = start({}, { amountMinor: 101 });
    await context.ipn('confirmed', 0.95, { price_amount: 1.01, pay_amount: 1 });
    expect(context.alerts).toMatchObject([{ amount: '$1.01' }]);
  });

  it('follows UNDERPAYMENT_TOLERANCE_PERCENT', async () => {
    const context = start({ UNDERPAYMENT_TOLERANCE_PERCENT: '0' });
    await context.ipn('confirmed', 1.98);
    expect(context.alerts).toMatchObject([{ amount: '$99.00' }]);
  });
});

describe('when the amount received changes or is missing', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no amounts at all', { pay_amount: undefined, actually_paid: undefined, price_amount: undefined }],
    ['a null amount paid', { actually_paid: null }],
    ['an amount of the wrong type', { actually_paid: { value: 2 } }],
    ['text for an amount', { pay_amount: 'two' }],
    ['a price in another currency', { price_currency: 'jpy' }],
    ['a price currency of the wrong type', { price_currency: 5 }],
    ['nothing paid', { actually_paid: 0 }],
  ])('credits nothing with %s, then alerts once the amount is known', async (_label, overrides) => {
    const context = start();
    await context.ipn('confirmed', 2, overrides);
    expect(context.donation().status).toBe('confirmed');
    expect(context.alerts).toEqual([]);
    expect(context.boards()).toEqual(notListed);

    await context.ipn('finished', 0.02);
    expect(context.alerts).toMatchObject([{ amount: '$1.00' }]);
  });

  it('corrects the boards when a later status reports less, or more', async () => {
    const context = start();
    await context.ipn('confirmed', 2);
    await context.ipn('sending', 0.02);
    expect(context.boards()).toEqual(listedAt(100));
    await context.ipn('partially_paid', 1);
    expect(context.boards()).toEqual(listedAt(5_000));
    expect(context.alerts).toHaveLength(1);
  });

  it.each([null, 0, '0.00'])('keeps the known amount when a later status reports %j', async (paid) => {
    const context = start();
    await context.ipn('confirmed', 1);
    await context.ipn('finished', paid);
    expect(context.boards()).toEqual(listedAt(5_000));
  });
});

describe('a second payment for the same donation', () => {
  it('does not carry over the first payment’s amount', async () => {
    const context = start({ ALERT_ON_STATUS: 'finished' });
    await context.ipn('failed', 2);
    await context.ipn('finished', null, { payment_id: 2 });
    expect(context.alerts).toEqual([]);
  });

  it('replaces a smaller one', async () => {
    const context = start();
    await context.ipn('partially_paid', 0.02);
    await context.ipn('finished', 100, { payment_id: 2, pay_currency: 'trx', pay_amount: 100 });
    expect(context.boards()).toEqual(listedAt(10_000));
  });

  it.each([
    ['is worth less', 'finished', 0.02],
    ['expires unpaid', 'expired', 0],
    ['fails', 'failed', 0],
  ])('leaves the first alone when it %s', async (_label, status, paid) => {
    const context = start();
    await context.ipn('finished', 2);
    await context.ipn(status, paid, { payment_id: 2, pay_currency: 'trx' });
    expect(context.boards()).toEqual(listedAt(10_000));
    expect(context.donation()).toMatchObject({ status: 'finished', nowpaymentsPaymentId: '1' });
  });

  for (const first of ['expired', 'failed']) {
    it.each(['confirmed', 'sending', 'partially_paid', 'finished'])(`counts at once when the first ${first} and it is %s`, async (second) => {
      const context = start();
      await context.ipn(first, 0);
      await context.ipn(second, 1, { payment_id: 2, pay_currency: 'trx' });
      expect(context.alerts).toMatchObject([{ amount: '$50.00' }]);
      expect(context.boards()).toEqual(listedAt(5_000));
    });
  }

  it.each(['refunded', 'failed', 'expired'])('does not hide the first when it is %s', async (status) => {
    const context = start();
    await context.ipn('finished', 1);
    await context.ipn('confirmed', 1, { payment_id: 2 });
    expect(context.boards()).toEqual(listedAt(10_000));
    await context.ipn(status, 1, { payment_id: 2 });
    expect(context.boards()).toEqual(listedAt(5_000));
    expect(context.donation().status).toBe('finished');
  });

  it('is added to the first, up to the amount asked for, with one alert', async () => {
    const context = start();
    await context.ipn('partially_paid', 0.5);
    await context.ipn('partially_paid', 25, { payment_id: 2, pay_currency: 'trx', pay_amount: 100 });
    expect(context.boards()).toEqual(listedAt(5_000));
    await context.ipn('finished', 2, { payment_id: 3 });
    expect(context.boards()).toEqual(listedAt(10_000));
    expect(context.alerts.map((alert) => alert.amount)).toEqual(['$25.00']);
  });

  it('is not added before it has got as far as alerts need', async () => {
    const context = start();
    await context.ipn('finished', 1);
    await context.ipn('confirming', 1, { payment_id: 2 });
    expect(context.boards()).toEqual(listedAt(5_000));
  });

  it('adds exact values, so two halves of an odd amount count in full without a tolerance', async () => {
    const context = start({ UNDERPAYMENT_TOLERANCE_PERCENT: '0' }, { amountMinor: 101 });
    const half = { price_amount: 1.01, pay_amount: 2 };
    await context.ipn('finished', 1, half);
    await context.ipn('finished', 1, { ...half, payment_id: 2 });
    expect(context.boards()).toEqual(listedAt(101));
  });

  it('follows its own order: an old callback for one does not depend on the other', async () => {
    const context = start();
    await context.ipn('finished', 1);
    await context.ipn('sending', 0.5, { payment_id: 2 });
    await context.ipn('confirming', 0.1, { payment_id: 2 });
    expect(context.boards()).toEqual(listedAt(7_500));
  });

  it('counts money that reaches an expired payment late', async () => {
    const context = start();
    await context.ipn('expired', 0);
    await context.ipn('partially_paid', 1);
    expect(context.boards()).toEqual(listedAt(5_000));
  });

  it.each([0, '0', 1, '1'])('is not mistaken for a repeat deposit with parent id %j on payment 1', async (parentId) => {
    const context = start();
    await context.ipn('confirmed', 1, { parent_payment_id: parentId });
    expect(context.alerts).toMatchObject([{ amount: '$50.00' }]);
    expect(context.boards()).toEqual(listedAt(5_000));
  });

  it('is not credited with a real parent id, even as the first callback seen', async () => {
    const context = start();
    await context.ipn('finished', 2, { payment_id: 2, parent_payment_id: 1 });
    expect(context.alerts).toEqual([]);
    expect(context.donation()).toMatchObject({ status: 'created', creditedMinor: null });
    expect(await context.adminPage()).toMatch(/Repeat deposit[^<]*not credited/);
  });

  it.each([
    ['of a small sum priced as itself', { pay_amount: 0.02 }, 0.02],
    ['of the full amount', {}, 2],
    ['in another coin', { pay_currency: 'usdttrc20' }, 2],
  ])('is not credited when it is a repeat deposit %s', async (_label, overrides, paid) => {
    const context = start();
    await context.ipn('partially_paid', 0.02);
    await context.ipn('finished', paid, { payment_id: 2, parent_payment_id: 1, ...overrides });
    expect(context.boards()).toEqual(listedAt(100));
    expect(context.donation()).toMatchObject({ status: 'partially_paid', nowpaymentsPaymentId: '1' });
    expect(await context.adminPage()).toMatch(/Repeat deposit[^<]*not credited/);
  });

  it('shows a repeat deposit without an order id under the donation it belongs to', async () => {
    const context = start();
    await context.ipn('waiting', 0);
    await context.ipn('finished', 1.5, { payment_id: 2, parent_payment_id: 1, order_id: null });
    expect(context.alerts).toEqual([]);
    // Listed among the paid ones although nothing is credited: money arrived.
    const page = await context.adminPage();
    expect(page).toMatch(/Repeat deposit[^<]*not credited/);
    expect(page).toContain('1.5 LTC received');
    expect(page).toContain('This service cannot credit it');
    expect(page).toContain('test-alert page');
  });

  it('withdraws the credit of a payment that turns out to be a repeat deposit', async () => {
    const context = start();
    await context.ipn('partially_paid', 0.02);
    await context.ipn('confirmed', 2, { payment_id: 2 });
    await context.ipn('finished', 2, { payment_id: 2, parent_payment_id: 1 });
    await context.ipn('finished', 2, { payment_id: 2 });
    expect(context.boards()).toEqual(listedAt(100));
  });

  it('credits nothing when the same payment changes coin', async () => {
    const context = start();
    await context.ipn('waiting', 0);
    await context.ipn('finished', 2, { pay_currency: 'usdttrc20' });
    expect(context.alerts).toEqual([]);
  });
});

describe('a donation whose money never came or went back', () => {
  for (const paid of ['partially_paid', 'finished']) {
    it.each(['expired', 'failed'])(`stays credited when a late %s follows ${paid}`, async (late) => {
      const context = start();
      await context.ipn(paid, 1);
      await context.ipn(late, 0);
      expect(context.boards()).toEqual(listedAt(5_000));
      expect(context.donation().status).toBe(paid);
    });
  }

  it.each(['expired', 'failed', 'refunded'])('is unlisted and not replayed once %s', async (status) => {
    const context = start({ ALERT_ON_STATUS: 'confirming' });
    await context.ipn('confirming', 2);
    expect(context.boards()).toEqual(listedAt(10_000));
    expect(context.pending()).toHaveLength(1);
    await context.ipn(status, 2);
    expect(context.boards()).toEqual(notListed);
    expect(context.pending()).toEqual([]);
  });
});
