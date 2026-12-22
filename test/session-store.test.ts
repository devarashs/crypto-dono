import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    vi.useRealTimers();
    for (const app of apps.splice(0)) await app.close();
  });

  /** One server process over a database; a second call is the same server after a restart. */
  function start(database: Database, now = () => new Date(), adminPassword = password) {
    const app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'https://dono.example.com',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: 's',
        OVERLAY_TOKEN: 'overlay-token-for-tests-0123456789',
        LOG_LEVEL: 'fatal',
        ADMIN_PASSWORD: adminPassword,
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

  async function signIn(app: FastifyInstance, withPassword = password): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ password: withPassword }).toString(),
    });
    const cookie = response.cookies.find((candidate) => candidate.name === 'crypto_dono_admin')!;
    return `${cookie.name}=${cookie.value}`;
  }

  const sessionCount = (database: Database) =>
    (database.prepare('SELECT COUNT(*) AS count FROM admin_sessions').get() as { count: number }).count;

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

  it('leaves out the store id when a session has never been regenerated', () => {
    const database = openDatabase(':memory:');
    const storeId = 'a-store-id-for-tests-0123456789';
    const session = { cookie: { originalMaxAge: 1000, expires: new Date() }, __fastifySessionMetadata: { generation: storeId } };
    createSqliteSessionStore(database).set(storeId, session, (error) => expect(error).toBeUndefined());
    expect(JSON.stringify(database.prepare('SELECT * FROM admin_sessions').all())).not.toContain(storeId);
  });

  it('asks for a new sign-in when a session from an earlier version has no password on record', async () => {
    const database = openDatabase(':memory:');
    // Before @fastify/session 11.1.6 the cookie held one id, and the row had no metadata.
    const oldId = 'an-id-from-an-earlier-version-0123456789';
    const cookie = { originalMaxAge: 1_209_600_000, expires: new Date(Date.now() + 1_209_600_000), path: '/admin' };
    database
      .prepare('INSERT INTO admin_sessions (id_hash, data, expires_at) VALUES (?, ?, ?)')
      .run(createHash('sha256').update(oldId).digest('hex'), JSON.stringify({ cookie, isAdmin: true }), cookie.expires.toISOString());
    const oldCookie = `crypto_dono_admin=${encodeURIComponent(new Signer(secret).sign(oldId))}`;

    expect((await adminPage(start(database), oldCookie)).headers.location).toBe('/admin/login');
    expect(sessionCount(database)).toBe(0);
  });

  it('ends every session when ADMIN_PASSWORD changes', async () => {
    const database = openDatabase(':memory:');
    const newPassword = 'another long battery staple';
    const cookie = await signIn(start(database));

    const afterChange = start(database, undefined, newPassword);
    expect((await afterChange.inject({ method: 'GET', url: '/admin/login', headers: { cookie } })).statusCode).toBe(200);
    expect((await adminPage(afterChange, cookie)).headers.location).toBe('/admin/login');
    expect(sessionCount(database)).toBe(0);
    // Changing it back does not revive the old session; the new password works.
    expect((await adminPage(start(database), cookie)).headers.location).toBe('/admin/login');
    expect((await adminPage(afterChange, await signIn(afterChange, newPassword))).statusCode).toBe(200);
  });

  it('never stores the password or a plain hash of it', async () => {
    const database = openDatabase(':memory:');
    await signIn(start(database));
    const stored = JSON.stringify(database.prepare('SELECT * FROM admin_sessions').all());
    expect(stored).not.toContain(password);
    expect(stored).not.toContain(createHash('sha256').update(password).digest('hex'));
  });

  it('ends a session 90 days after signing in, however often it is used', async () => {
    const day = 24 * 60 * 60 * 1000;
    const start90 = Date.parse('2026-10-01T00:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'], now: start90 });
    const database = openDatabase(':memory:');
    const app = start(database);
    const cookie = await signIn(app);
    for (let elapsed = 10; elapsed < 90; elapsed += 10) {
      vi.setSystemTime(start90 + elapsed * day);
      expect((await adminPage(app, cookie)).statusCode, `day ${elapsed}`).toBe(200);
    }
    vi.setSystemTime(start90 + 90 * day);
    expect((await adminPage(app, cookie)).headers.location).toBe('/admin/login');
    expect(sessionCount(database)).toBe(0);
  });

  it('signs out everywhere, for good, and only when asked by an admin', async () => {
    const database = openDatabase(':memory:');
    const app = start(database);
    const [laptop, phone] = [await signIn(app), await signIn(app)];
    const signOutEverywhere = (headers = {}) => app.inject({ method: 'POST', url: '/admin/logout-everywhere', headers });

    await signOutEverywhere();
    expect((await adminPage(app, phone)).statusCode).toBe(200);

    expect((await signOutEverywhere({ cookie: laptop })).headers.location).toBe('/admin/login');
    expect(sessionCount(database)).toBe(0);
    for (const cookie of [laptop, phone]) {
      expect((await adminPage(app, cookie)).headers.location).toBe('/admin/login');
      expect((await adminPage(start(database), cookie)).headers.location).toBe('/admin/login');
    }
    expect((await adminPage(app, await signIn(app))).statusCode).toBe(200);
  });

  it('signs out one browser without touching the others', async () => {
    const database = openDatabase(':memory:');
    const app = start(database);
    const [laptop, phone] = [await signIn(app), await signIn(app)];
    await app.inject({ method: 'POST', url: '/admin/logout', headers: { cookie: laptop } });
    expect((await adminPage(app, laptop)).headers.location).toBe('/admin/login');
    expect((await adminPage(app, phone)).statusCode).toBe(200);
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
