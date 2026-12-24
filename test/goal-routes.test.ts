import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAlertHub } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';
import { paidDonation } from './support/paid-donation.ts';

const password = 'correct horse battery staple';
const token = 'overlay-token-for-tests-0123456789';
const goalForm = { title: 'New <b>mic</b>', target: '20', currency: 'usd', startsOn: '2026-01-01' };

describe('donation goal and CSV export', () => {
  let app: FastifyInstance;
  let store: ReturnType<typeof createInMemoryStore>;
  let cookie: string;

  const get = (url: string, headers: Record<string, string> = { cookie }) => app.inject({ method: 'GET', url, headers });
  const post = (url: string, fields: Record<string, string> = {}, headers: Record<string, string> = { cookie }) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      payload: new URLSearchParams(fields).toString(),
    });
  const feed = async () => (await get(`/overlay/${token}/goal.json`, {})).json();

  beforeEach(async () => {
    store = createInMemoryStore();
    app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'https://dono.example.com',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: 's',
        OVERLAY_TOKEN: token,
        LOG_LEVEL: 'fatal',
        ADMIN_PASSWORD: password,
      }),
      {
        ...store,
        nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
        alertHub: createAlertHub(),
        adminSessionSecret: 'a'.repeat(64),
      },
    );
    const session = (await post('/admin/login', { password }, {})).cookies.find(({ name }) => name === 'crypto_dono_admin');
    cookie = `${session!.name}=${session!.value}`;
  });
  afterEach(() => app.close());

  it('refuses all of it to a signed-out visitor', async () => {
    store.goals.save({ title: 'Mic', targetMinor: 100, currency: 'usd', startsOn: '2026-01-01' });
    for (const response of [
      await get('/admin/donations.csv', {}),
      await get('/admin/goal', {}),
      await post('/admin/goal', goalForm, {}),
      await post('/admin/goal/remove', {}, {}),
    ]) {
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe('/admin/login');
      expect(response.body).toBe('');
    }
    expect(store.goals.progress()?.title).toBe('Mic');
  });

  it('refuses a goal posted from another site', async () => {
    for (const url of ['/admin/goal', '/admin/goal/remove']) {
      expect((await post(url, goalForm, { cookie, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    }
    expect(store.goals.progress()).toBeNull();
  });

  it('sets, shows, changes and removes the goal from the admin page', async () => {
    expect((await get('/admin')).body).toContain('No goal is set.');
    const blank = (await get('/admin/goal')).body;
    expect(blank).toContain(`value="${new Date().toISOString().slice(0, 10)}"`);

    expect((await post('/admin/goal', goalForm)).headers.location).toBe('/admin?notice=goal-saved');
    await paidDonation(store, 'Ann');
    const admin = (await get('/admin')).body;
    expect(admin).toContain('New &lt;b&gt;mic&lt;/b&gt;: $5.00 of $20.00 (25%) since 2026-01-01.');
    expect(admin).toContain(`https://dono.example.com/overlay/${token}/goal`);
    expect((await get('/admin/goal')).body).toContain('value="20.00"');

    expect((await post('/admin/goal/remove')).headers.location).toBe('/admin?notice=goal-removed');
    expect(store.goals.progress()).toBeNull();
  });

  it('shows the form again with the problem, and keeps the goal as it was', async () => {
    await post('/admin/goal', goalForm);
    const response = await post('/admin/goal', { ...goalForm, title: 'Other', target: '"><script>' });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('aria-describedby="target-error"');
    expect(response.body).toContain('value="Other"');
    expect(response.body).not.toContain('"><script>');
    expect(store.goals.progress()?.title).toBe(goalForm.title);
  });

  it('offers currencies of earlier donations, and refuses others', async () => {
    store.donations.create({ donorName: 'A', message: '', amountMinor: 5, currency: 'eur' });
    expect((await get('/admin/goal')).body).toContain('<option value="eur">EUR</option>');
    expect((await post('/admin/goal', { ...goalForm, currency: 'eur' })).statusCode).toBe(303);
    expect((await post('/admin/goal', { ...goalForm, currency: 'gbp' })).statusCode).toBe(400);
  });

  it('serves the overlay page with its own script and without the token', async () => {
    const response = await get(`/overlay/${token}/goal`, {});
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toContain("script-src 'self'");
    expect(response.body).not.toContain(token);
    for (const file of ['goal.js', 'goal.css']) {
      expect(response.body).toContain(`/static/${file}`);
      expect((await get(`/static/${file}`, {})).statusCode).toBe(200);
    }
  });

  it('feeds the overlay totals only, never donors', async () => {
    expect(await feed()).toEqual({ goal: null });
    await post('/admin/goal', goalForm);
    await paidDonation(store, 'Ann');
    expect(await feed()).toEqual({ goal: { title: goalForm.title, raised: '$5.00', target: '$20.00', percent: 25 } });
  });

  it('answers 404 without the right token', async () => {
    for (const path of ['goal', 'goal.json']) {
      expect((await get(`/overlay/wrong-token-wrong-token-wrong/${path}`)).statusCode, path).toBe(404);
    }
  });

  it('downloads the donations as a CSV file that is not cached', async () => {
    await paidDonation(store, '=1+1');
    const response = await get('/admin/donations.csv');
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({
      'content-type': 'text/csv; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    expect(response.headers['content-disposition']).toMatch(/^attachment; filename="donations-\d{4}-\d\d-\d\d\.csv"$/);
    expect(response.body).toMatch(/"'=1\+1","","5\.00","5\.00","USD","finished","payment-/);
  });
});
