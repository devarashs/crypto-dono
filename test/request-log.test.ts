import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAlertHub } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createRequestSerializer } from '../src/web/request-log.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';

const token = 'overlay-token-for-tests-0123456789';

const encodeEveryCharacter = (text: string) =>
  [...text].map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');

// Fastify turns these away before it logs them; the serializer must not rely on that.
describe('request serializer', () => {
  const loggedUrl = (url: string) =>
    createRequestSerializer(token)({ method: 'GET', url, host: 'dono.example.com', ip: '203.0.113.9' } as FastifyRequest).url;

  it.each([
    [`/overlay/${encodeEveryCharacter(token).replaceAll('%', '%25')}`, '/overlay/[token]'],
    [`/overlay/${encodeEveryCharacter(token).replaceAll('%', '%2525')}`, '[encoded path]'],
    // Malformed encodings, which decodeURIComponent would throw on.
    [`/%6fverlay/${encodeEveryCharacter(token)}/%zz%c3%`, '/overlay/[token]/%zz%c3%'],
    [`/%zz/${encodeEveryCharacter(token)}`, '/%zz/[token]'],
  ])('records %s as %s', (url, logged) => {
    expect(loggedUrl(url)).toBe(logged);
  });

  it('gives up on a path that is still encoded, without spending long on it', () => {
    const startedAt = performance.now();
    expect(loggedUrl(`/%${'25'.repeat(100_000)}41`)).toBe('[encoded path]');
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});

describe('request log', () => {
  let app: FastifyInstance;
  let store: ReturnType<typeof createInMemoryStore>;
  const createInvoice = vi.fn(async () => ({ invoiceId: '555', invoiceUrl: 'https://nowpayments.io/x' }));
  afterEach(() => app.close());

  function build() {
    const lines: string[] = [];
    store = createInMemoryStore();
    const { donations, leaderboard, connections } = store;
    app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'https://dono.example.com',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: 's',
        OVERLAY_TOKEN: token,
        ADMIN_PASSWORD: 'correct horse battery staple',
        LOG_LEVEL: 'trace',
      }),
      {
        donations,
        leaderboard,
        connections,
        nowPayments: { createInvoice },
        alertHub: createAlertHub(),
        adminSessionSecret: 'a'.repeat(64),
        logStream: { write: (line) => lines.push(line) },
      },
    );
    return lines;
  }

  const loggedUrls = (lines: string[]) =>
    lines.flatMap((line) => (JSON.parse(line) as { req?: { url: string } }).req?.url ?? []);

  it.each([
    [`/overlay/${token}`, '/overlay/[token]'],
    [`/overlay/${token}/test?sent=1`, '/overlay/[token]/test'],
    [`//overlay//${token}/`, '//overlay//[token]/'],
    [`/%6fverlay/${token}/chat`, '/overlay/[token]/chat'],
    [`/%6Fverlay/${encodeEveryCharacter(token)}/chat`, '/overlay/[token]/chat'],
    [`/overlay%2F${encodeEveryCharacter(token)}`, '/overlay/[token]'],
    ['/thanks%3Fdonation=private-value', '/thanks'],
    [`/overlay/${token}/alerts/abcdefgh-private-value/shown`, '/overlay/[token]/alerts/abcdefgh/shown'],
    ['/admin/donations/abcdefgh-private-value/replay', '/admin/donations/abcdefgh/replay'],
    ['/sounds/air-horn/audio', '/sounds/air-horn/audio'],
    ['/overlay/a-mistyped-token-0123456789/board', '/overlay/[token]/board'],
    ['/thanks?donation=private-value', '/thanks'],
    ['/admin/twitch/callback?code=private-value&state=private-value', '/admin/twitch/callback'],
    ['/healthz', '/healthz'],
  ])('records %s as %s', async (url, logged) => {
    const lines = build();
    await app.inject({ method: 'GET', url });
    expect(loggedUrls(lines)).toEqual([logged]);
    expect(lines.join('')).not.toMatch(/overlay-token-for-tests|a-mistyped-token|private-value/);
  });

  it('records only the start of a donation id, through checkout and payment', async () => {
    const lines = build();
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    await app.inject({ method: 'POST', url: '/donate', headers: form, payload: 'amount=5&donorName=Ann' });
    createInvoice.mockRejectedValueOnce(new Error('unreachable'));
    await app.inject({ method: 'POST', url: '/donate', headers: form, payload: 'amount=5&donorName=Bob' });
    const ids = store.donations.listPage({ paidOnly: false, limit: 10 }).donations.map((donation) => donation.publicId);
    expect(ids).toHaveLength(2);

    // Keys in alphabetical order, as NOWPayments signs them.
    const payload = JSON.stringify({ invoice_id: 555, order_id: ids[1], payment_id: 7, payment_status: 'finished' });
    const signature = createHmac('sha512', 's').update(payload).digest('hex');
    const ipn = await app.inject({
      method: 'POST',
      url: '/webhooks/nowpayments',
      headers: { 'content-type': 'application/json', 'x-nowpayments-sig': signature },
      payload,
    });
    expect(ipn.statusCode).toBe(200);

    const log = lines.join('');
    for (const message of ['Invoice created', 'invoice failed', 'Payment status updated']) expect(log).toContain(message);
    for (const id of ids) {
      expect(log).toContain(`"donationId":"${id.slice(0, 8)}"`);
      expect(log).not.toContain(id);
    }
  });

  it('still records who asked, and for what', async () => {
    const lines = build();
    await app.inject({ method: 'GET', url: '/', remoteAddress: '203.0.113.9' });
    expect(JSON.parse(lines.find((line) => line.includes('"req":'))!).req).toMatchObject({
      method: 'GET',
      url: '/',
      host: 'localhost:80',
      remoteAddress: '203.0.113.9',
    });
  });
});
