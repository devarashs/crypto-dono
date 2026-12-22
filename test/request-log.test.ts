import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createAlertHub } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';

const token = 'overlay-token-for-tests-0123456789';

describe('request log', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  function build() {
    const lines: string[] = [];
    const { donations, leaderboard, connections } = createInMemoryStore();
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
        nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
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
    [`/%6fverlay/${token}/chat`, '/%6fverlay/[token]/chat'],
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
