import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAlertHub, type OverlayAlert } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { DonationStatus } from '../src/donations/donation-repository.ts';
import { canonicalForms, signCanonicalBody } from '../src/nowpayments/ipn-signature.ts';
import { NowPaymentsApiError } from '../src/nowpayments/nowpayments-client.ts';
import { parsePaymentReport } from '../src/nowpayments/payment-report.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';

const ipnSecret = 'ipn-secret-for-tests';
const adminPassword = 'correct horse battery';
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

describe('payment reconciliation', () => {
  let app: FastifyInstance;
  let store: ReturnType<typeof createInMemoryStore>;
  let alerts: OverlayAlert[];
  /** What the stubbed NOWPayments answers, by payment id. */
  let remote: Map<string, Record<string, unknown> | Error>;
  let getPayment: ReturnType<typeof vi.fn<(id: string, signal?: AbortSignal) => Promise<ReturnType<typeof parsePaymentReport>>>>;

  beforeEach(() => start());

  async function start(environment: Record<string, string> = {}) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: new Date('2026-10-11T12:00:00Z') });
    remote = new Map();
    alerts = [];
    store = createInMemoryStore();
    getPayment = vi.fn(async (id) => {
      const answer = remote.get(id) ?? new NowPaymentsApiError(404, 'not found');
      if (answer instanceof Error) throw answer;
      return parsePaymentReport(answer);
    });
    const alertHub = createAlertHub();
    alertHub.subscribe((alert) => alerts.push(alert));
    app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'https://dono.example.com',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: ipnSecret,
        OVERLAY_TOKEN: 'overlay-token-for-tests-0123456789',
        LOG_LEVEL: 'fatal',
        ADMIN_PASSWORD: adminPassword,
        ...environment,
      }),
      { ...store, alertHub, nowPayments: { createInvoice: vi.fn() }, paymentStatus: { getPayment }, adminSessionSecret: 'a'.repeat(64) },
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
  }
  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  const create = () => store.donations.create({ donorName: 'Ann', message: '', amountMinor: 500, currency: 'usd' }).publicId;
  /** NOWPayments' view of a $5 payment costing 1 LTC. */
  const payment = (orderId: string | null, id: string, status: DonationStatus, paid: number, more: Record<string, unknown> = {}) => ({
    payment_id: Number(id), order_id: orderId, invoice_id: null, payment_status: status,
    price_amount: 5, price_currency: 'usd', pay_amount: 1, pay_currency: 'ltc', actually_paid: paid, ...more,
  });
  async function callback(body: Record<string, unknown>) {
    const [, canonical] = canonicalForms(body)[0]!;
    const response = await app.inject({
      method: 'POST', url: '/webhooks/nowpayments', payload: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-nowpayments-sig': signCanonicalBody(canonical, ipnSecret) },
    });
    expect(response.statusCode).toBe(200);
  }
  async function adminPage(): Promise<string> {
    const login = await app.inject({
      method: 'POST', url: '/admin/login', payload: new URLSearchParams({ password: adminPassword }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    return (await app.inject({ method: 'GET', url: '/admin', headers: { cookie } })).body;
  }
  const board = () => store.leaderboard.biggest('usd', 10).map((row) => row.amountMinor);
  const waitingAlerts = () => store.donations.listPendingAlerts('2000-01-01');

  /** Lets time pass a minute at a time, so each run finishes before the next. */
  async function pass(duration: number, step = minute) {
    for (let elapsed = 0; elapsed < duration; elapsed += step) {
      await vi.advanceTimersByTimeAsync(step);
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    }
  }

  it('recovers a missed finished callback with exactly one alert', async () => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    remote.set('1', payment(id, '1', 'finished', 1));
    await pass(10 * minute);
    expect(alerts).toMatchObject([{ id, amount: '$5.00' }]);
    expect(store.donations.findByPublicId(id)).toMatchObject({ status: 'finished', creditedMinor: 500 });
    expect(await adminPage()).toContain('Found by a status check');

    await callback(payment(id, '1', 'finished', 1));
    await pass(day, 10 * minute);
    expect(alerts).toHaveLength(1);
    expect(getPayment).toHaveBeenCalledTimes(1);
  });

  it('credits what arrived, through the same rules as a callback', async () => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    remote.set('1', payment(id, '1', 'finished', 0.2));
    await pass(10 * minute);
    expect(alerts).toMatchObject([{ amount: '$1.00' }]);
  });

  it('finds money sent after a payment expired, for which no callback is sent', async () => {
    const id = create();
    await callback(payment(id, '1', 'expired', 0));
    remote.set('1', payment(id, '1', 'expired', 0));
    await pass(2 * hour);
    expect(alerts).toEqual([]);
    remote.set('1', payment(id, '1', 'partially_paid', 0.5));
    await pass(2 * hour);
    expect(alerts).toMatchObject([{ amount: '$2.50' }]);
  });

  it.each<[DonationStatus, number, string]>([['finished', 1, '$5.00'], ['partially_paid', 0.5, '$2.50']])(
    'keeps a %s callback that arrives while NOWPayments is still answering "expired"',
    async (status, paid, amount) => {
      const id = create();
      await callback(payment(id, '1', 'waiting', 0));
      let answer = (_report: ReturnType<typeof parsePaymentReport>) => {};
      getPayment.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      await pass(6 * minute);
      await callback(payment(id, '1', status, paid));
      answer(parsePaymentReport(payment(id, '1', 'expired', 0)));
      await pass(minute);
      expect(alerts).toMatchObject([{ amount }]);
      expect(store.donations.findByPublicId(id)).toMatchObject({ status, creditedMinor: paid * 500 });
    },
  );

  it('keeps recovered late money when an "expired" callback is repeated', async () => {
    const id = create();
    await callback(payment(id, '1', 'expired', 0));
    remote.set('1', payment(id, '1', 'partially_paid', 0.5));
    await pass(10 * minute);
    await callback(payment(id, '1', 'expired', 0));
    await callback(payment(id, '1', 'failed', 0));
    expect(alerts).toMatchObject([{ amount: '$2.50' }]);
    expect(store.donations.findByPublicId(id)).toMatchObject({ status: 'partially_paid', creditedMinor: 250 });
  });

  it('credits a payment found days later without surprising the stream', async () => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    remote.set('1', payment(id, '1', 'waiting', 0));
    await pass(2 * day, 10 * minute);
    remote.set('1', payment(id, '1', 'confirmed', 0.5));
    await pass(day, 10 * minute);
    expect(board()).toEqual([250]);
    // A later status, by callback, does not bring the alert back either.
    await callback(payment(id, '1', 'finished', 1));
    expect(board()).toEqual([500]);
    expect(alerts).toEqual([]);
    expect(waitingAlerts()).toEqual([]);
    const page = await adminPage();
    expect(page).toContain('Found by a status check, too late to alert');
    expect(page).toContain('Replay alert');
    expect(page).not.toContain('Alert shown');
  });

  it('takes the age limit from DONATION_REPLAY_MINUTES', async () => {
    await app.close();
    await start({ DONATION_REPLAY_MINUTES: '30' });
    const [early, late] = [create(), create()];
    await callback(payment(early, '1', 'waiting', 0));
    await callback(payment(late, '2', 'waiting', 0));
    remote.set('1', payment(early, '1', 'finished', 1));
    remote.set('2', payment(late, '2', 'waiting', 0));
    await pass(40 * minute);
    remote.set('2', payment(late, '2', 'finished', 1));
    await pass(hour);
    expect(alerts.map((alert) => alert.id)).toEqual([early]);
    expect(board()).toEqual([500, 500]);
  });

  it('still alerts for a callback, however old the donation', async () => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    remote.set('1', payment(id, '1', 'waiting', 0));
    await pass(2 * day, 10 * minute);
    await callback(payment(id, '1', 'finished', 1));
    expect(alerts).toHaveLength(1);
    expect(await adminPage()).not.toContain('Found by a status check');
  });

  it('asks less and less often, and stops after 14 days', async () => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    remote.set('1', payment(id, '1', 'waiting', 0));
    await pass(4 * minute);
    expect(getPayment).not.toHaveBeenCalled();
    await pass(56 * minute);
    const firstHour = getPayment.mock.calls.length;
    expect(firstHour).toBeGreaterThan(3);
    expect(firstHour).toBeLessThan(12);
    await pass(9 * day, 10 * minute);
    getPayment.mockClear();
    await pass(day, 10 * minute);
    expect(getPayment).toHaveBeenCalledTimes(2);
    await pass(5 * day, 10 * minute);
    getPayment.mockClear();
    await pass(2 * day, 10 * minute);
    expect(getPayment).not.toHaveBeenCalled();
  });

  it('does not ask about finished, failed, refunded or partially paid payments', async () => {
    for (const [index, status] of (['finished', 'failed', 'refunded', 'partially_paid'] as const).entries()) {
      await callback(payment(create(), String(index + 1), status, 1));
    }
    await pass(day, 10 * minute);
    expect(getPayment).not.toHaveBeenCalled();
  });

  it('asks about a paid one whose amount was never reported', async () => {
    const id = create();
    await callback(payment(id, '1', 'finished', 1, { actually_paid: null }));
    expect(alerts).toEqual([]);
    remote.set('1', payment(id, '1', 'finished', 1));
    await pass(10 * minute);
    expect(alerts).toHaveLength(1);
  });

  it('spreads many payments over several runs', async () => {
    for (let id = 1; id <= 25; id += 1) {
      const orderId = create();
      await callback(payment(orderId, String(id), 'waiting', 0));
      remote.set(String(id), payment(orderId, String(id), 'finished', 1));
    }
    const perMinute: number[] = [];
    for (let run = 0; run < 9; run += 1) {
      getPayment.mockClear();
      await pass(minute);
      perMinute.push(getPayment.mock.calls.length);
    }
    expect(perMinute.filter((count) => count > 0)).toEqual([10, 10, 5]);
    expect(alerts).toHaveLength(25);
  });

  it.each([
    ['is limiting requests', new NowPaymentsApiError(429, '')],
    ['is failing', new NowPaymentsApiError(503, '')],
    ['cannot be reached', new TypeError('fetch failed')],
  ])('backs off altogether when NOWPayments %s, then recovers', async (_label, error) => {
    const ids = [create(), create()];
    for (const [index, id] of ids.entries()) {
      await callback(payment(id, String(index + 1), 'waiting', 0));
      remote.set(String(index + 1), error);
    }
    await pass(hour);
    // One request per attempt, not one per payment, with doubling pauses.
    expect(getPayment.mock.calls.length).toBeLessThanOrEqual(6);
    for (const [index, id] of ids.entries()) remote.set(String(index + 1), payment(id, String(index + 1), 'finished', 1));
    await pass(2 * hour);
    expect(alerts).toHaveLength(2);
  });

  it('carries on with the others when one payment is not found', async () => {
    const id = create();
    await callback(payment(create(), '1', 'waiting', 0));
    await callback(payment(id, '2', 'waiting', 0));
    remote.set('2', payment(id, '2', 'finished', 1));
    await pass(10 * minute);
    expect(alerts).toMatchObject([{ id }]);
  });

  it('is not held up for good by one payment that is always refused', async () => {
    const id = create();
    await callback(payment(create(), '1', 'waiting', 0));
    await callback(payment(id, '2', 'waiting', 0));
    remote.set('1', new NowPaymentsApiError(403, ''));
    remote.set('2', payment(id, '2', 'finished', 1));
    await pass(hour);
    expect(alerts).toMatchObject([{ id }]);
  });

  it.each([
    ['another payment', { payment_id: 99 }],
    ['another donation', { order_id: 'someone-else' }],
  ])('ignores an answer about %s', async (_label, more) => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    remote.set('1', payment(id, '1', 'finished', 1, more));
    await pass(10 * minute);
    expect(alerts).toEqual([]);
  });

  it('keeps a repeat deposit uncredited when the answer leaves out its parent', async () => {
    const id = create();
    await callback(payment(id, '1', 'waiting', 0));
    await callback(payment(id, '2', 'confirming', 1, { parent_payment_id: 1 }));
    remote.set('1', payment(id, '1', 'waiting', 0));
    remote.set('2', payment(null, '2', 'finished', 1));
    await pass(10 * minute);
    expect(store.donations.listPayments(store.donations.findByPublicId(id)!.id)).toMatchObject([{}, { status: 'finished', parentPaymentId: '1' }]);
    expect(alerts).toEqual([]);
  });

  it('stops asking, and cancels a request under way, when the service closes', async () => {
    await callback(payment(create(), '1', 'waiting', 0));
    let cancelled = false;
    getPayment.mockImplementation((_id, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => { cancelled = true; reject(signal!.reason as Error); });
    }));
    await pass(6 * minute);
    expect(getPayment).toHaveBeenCalledTimes(1);
    await app.close();
    expect(cancelled).toBe(true);
    await pass(hour);
    expect(getPayment).toHaveBeenCalledTimes(1);
  });
});
