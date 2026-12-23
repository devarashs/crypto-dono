import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Signer } from '@fastify/cookie';
import { createSqliteSessionStore } from '../src/admin/session-store.ts';
import { createAlertHub } from '../src/alerts/alert-hub.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDatabase, type Database } from '../src/database.ts';
import { createDonationRepository } from '../src/donations/donation-repository.ts';
import { createLeaderboardQueries } from '../src/donations/leaderboard.ts';
import { createConnectionStore } from '../src/platforms/connection-store.ts';

const password = 'correct horse battery staple';
const secret = 'a'.repeat(64);

describe('admin sign-ins kept in the database', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  /** One server process over a database; a second call is the same server after a restart. */
  function start(database: Database, now = () => new Date()) {
    const app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'https://dono.example.com',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: 's',
        OVERLAY_TOKEN: 'overlay-token-for-tests-0123456789',
        LOG_LEVEL: 'fatal',
        ADMIN_PASSWORD: password,
      }),
      {
        donations: createDonationRepository(database),
        leaderboard: createLeaderboardQueries(database),
        connections: createConnectionStore(database),
        nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
        alertHub: createAlertHub(),
        adminSessionSecret: secret,
        adminSessionStore: createSqliteSessionStore(database, now),
      },
    );
    apps.push(app);
    return app;
  }

  async function signIn(app: FastifyInstance): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ password }).toString(),
    });
    const cookie = response.cookies.find((candidate) => candidate.name === 'crypto_dono_admin')!;
    return `${cookie.name}=${cookie.value}`;
  }

  const adminPage = (app: FastifyInstance, cookie: string) => app.inject({ method: 'GET', url: '/admin', headers: { cookie } });

  it('keeps the admin signed in across a restart', async () => {
    const database = openDatabase(':memory:');
    const cookie = await signIn(start(database));
    const afterRestart = start(database);
    expect((await adminPage(afterRestart, cookie)).statusCode).toBe(200);
  });

  /** The store id inside a cookie: what finds its row, and must never be stored. */
  function storeIdOf(cookie: string): string {
    const encoded = /^@fastify\/session:v1\.([\w-]+)\./.exec(decodeURIComponent(cookie.split('=')[1]!))![1]!;
    return (JSON.parse(Buffer.from(encoded, 'base64url').toString()) as [string, string])[0];
  }

  it('stores only a hash of the id that finds a session', async () => {
    const database = openDatabase(':memory:');
    const app = start(database);
    const cookie = await signIn(app);
    await adminPage(app, cookie);
    const storeId = storeIdOf(cookie);
    const rows = database.prepare('SELECT id_hash, data FROM admin_sessions').all() as { id_hash: string; data: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id_hash).toBe(createHash('sha256').update(storeId).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(storeId);
  });

  it('keeps a sign-in saved by an earlier version, still without storing its id', async () => {
    const database = openDatabase(':memory:');
    // Before @fastify/session 11.1.6 the cookie held one id, and the row had no metadata.
    const oldId = 'an-id-from-an-earlier-version-0123456789';
    const cookie = { originalMaxAge: 1_209_600_000, expires: new Date(Date.now() + 1_209_600_000), path: '/admin' };
    database
      .prepare('INSERT INTO admin_sessions (id_hash, data, expires_at) VALUES (?, ?, ?)')
      .run(createHash('sha256').update(oldId).digest('hex'), JSON.stringify({ cookie, isAdmin: true }), cookie.expires.toISOString());
    const oldCookie = `crypto_dono_admin=${encodeURIComponent(new Signer(secret).sign(oldId))}`;

    const app = start(database);
    const response = await adminPage(app, oldCookie);
    expect(response.statusCode).toBe(200);
    const reissued = response.cookies.find((candidate) => candidate.name === 'crypto_dono_admin')!;
    expect((await adminPage(app, `${reissued.name}=${reissued.value}`)).statusCode).toBe(200);
    expect(JSON.stringify(database.prepare('SELECT * FROM admin_sessions').all())).not.toContain(oldId);
  });

  it('does not bring back a session that was signed out while a request was under way', async () => {
    const database = openDatabase(':memory:');
    const app = start(database);
    // Stands in for a slow request: the row goes after the session was read.
    app.addHook('preHandler', async () => {
      database.exec('DELETE FROM admin_sessions');
    });
    const cookie = await signIn(app);
    await adminPage(app, cookie);
    expect(database.prepare('SELECT COUNT(*) AS count FROM admin_sessions').get()).toEqual({ count: 0 });
  });

  it('extends the sign-in on each visit, and ends it 14 days after the last one', async () => {
    const database = openDatabase(':memory:');
    let clock = new Date('2026-10-01T00:00:00.000Z');
    const now = () => clock;
    const app = start(database, now);
    const cookie = await signIn(app);
    const expiry = () => (database.prepare('SELECT expires_at FROM admin_sessions').get() as { expires_at: string }).expires_at;
    const first = expiry();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await adminPage(app, cookie);
    expect(expiry() > first).toBe(true);

    clock = new Date(Date.parse(expiry()) + 1000);
    const afterLongBreak = await adminPage(start(database, now), cookie);
    expect(afterLongBreak.headers.location).toBe('/admin/login');
  });

  it('forgets the sign-in on sign-out', async () => {
    const database = openDatabase(':memory:');
    const app = start(database);
    const cookie = await signIn(app);
    await app.inject({ method: 'POST', url: '/admin/logout', headers: { cookie } });
    expect(database.prepare('SELECT COUNT(*) AS count FROM admin_sessions').get()).toEqual({ count: 0 });
    expect((await adminPage(start(database), cookie)).headers.location).toBe('/admin/login');
  });
});
