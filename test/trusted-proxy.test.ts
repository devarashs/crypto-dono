import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createAlertHub } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';

const visitor = '198.51.100.20';
const otherVisitor = '198.51.100.21';
const caddy = '172.18.0.3';

type Connection = { remoteAddress: string; forwardedFor?: string };

/**
 * The ways this service is deployed: the address that connects to it, and the
 * X-Forwarded-For it receives when a visitor sends `claimed` in their own.
 */
const setups: [name: string, trustProxy: string, connect: (from: string, claimed: string) => Connection][] = [
  // Caddy replaces what the visitor sent.
  ['Caddy on the Docker network', '', (from) => ({ remoteAddress: caddy, forwardedFor: from })],
  // Cloudflare keeps it and adds the visitor's address at the end.
  ['a tunnel on the same machine', '', (from, claimed) => ({ remoteAddress: '127.0.0.1', forwardedFor: `${claimed}, ${from}` })],
  ['a tunnel through Docker', '', (from, claimed) => ({ remoteAddress: '172.17.0.1', forwardedFor: `${claimed},${from}` })],
  ['a proxy at a listed address', '203.0.113.10', (from, claimed) => ({ remoteAddress: '203.0.113.10', forwardedFor: `${claimed}, ${from}` })],
  ['no proxy', 'off', (from, claimed) => ({ remoteAddress: from, forwardedFor: claimed })],
  ['no proxy, with the default setting', '', (from, claimed) => ({ remoteAddress: from, forwardedFor: claimed })],
];

describe('visitor addresses', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  function build(trustProxy: string) {
    const { donations, leaderboard, connections } = createInMemoryStore();
    app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'https://dono.example.com',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: 's',
        OVERLAY_TOKEN: 'overlay-token-for-tests-0123456789',
        ADMIN_PASSWORD: 'correct horse battery staple',
        LOG_LEVEL: 'fatal',
        TRUST_PROXY: trustProxy,
      }),
      {
        donations,
        leaderboard,
        connections,
        nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
        alertHub: createAlertHub(),
        adminSessionSecret: 'a'.repeat(64),
      },
    );
  }

  async function signInStatus({ remoteAddress, forwardedFor }: Connection): Promise<number> {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/login',
      remoteAddress,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(forwardedFor !== undefined && { 'x-forwarded-for': forwardedFor }),
      },
      payload: 'password=wrong',
    });
    return response.statusCode;
  }

  it.each(setups)('counts each visitor once, whatever they claim: %s', async (_name, trustProxy, connect) => {
    build(trustProxy);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await signInStatus(connect(visitor, `192.0.2.${attempt}`))).toBe(401);
    }
    expect(await signInStatus(connect(visitor, '192.0.2.99'))).toBe(429);
    expect(await signInStatus(connect(visitor, '10.0.0.1'))).toBe(429);
    // One visitor's limit is not another's.
    expect(await signInStatus(connect(otherVisitor, '192.0.2.99'))).toBe(401);
  });

  it.each([
    ['a trusted proxy', caddy, true],
    ['anyone else', visitor, false],
  ])('believes X-Forwarded-Proto from %s', async (_name, remoteAddress, secure) => {
    build('');
    const response = await app.inject({
      method: 'POST',
      url: '/admin/login',
      remoteAddress,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
      payload: new URLSearchParams({ password: 'correct horse battery staple' }).toString(),
    });
    expect(response.cookies[0]?.secure ?? false).toBe(secure);
  });
});
