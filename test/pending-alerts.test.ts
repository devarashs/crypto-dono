import { createHmac } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAlertHub, type OverlayAlert } from '../src/alerts/alert-hub.ts';
import { createAlertPresenter } from '../src/alerts/alert-presenter.ts';
import { createBannedWordFilter } from '../src/alerts/banned-words.ts';
import { createPendingAlerts } from '../src/alerts/pending-alerts.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createEventPresenter } from '../src/events/event-presenter.ts';
import type { TwitchApi } from '../src/twitch/twitch-api.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';
import { paidDonation } from './support/paid-donation.ts';

const token = 'overlay-token-for-tests-0123456789';
const eventSubSecret = 'eventsub-secret-for-tests-0123456789';

type Store = ReturnType<typeof createInMemoryStore>;

function configWith(environment: Record<string, string> = {}) {
  return loadConfig({
    PUBLIC_BASE_URL: 'https://dono.example.com',
    NOWPAYMENTS_API_KEY: 'k',
    NOWPAYMENTS_IPN_SECRET: 's',
    OVERLAY_TOKEN: token,
    LOG_LEVEL: 'fatal',
    TWITCH_CLIENT_ID: 'cid',
    TWITCH_CLIENT_SECRET: 'csecret',
    ...environment,
  });
}

describe('alerts that arrive with no overlay connected', () => {
  let store: Store;
  const apps: FastifyInstance[] = [];
  const streams: IncomingMessage[] = [];

  beforeEach(() => {
    store = createInMemoryStore();
    store.connections.connect('twitch', '111', 'streamer');
  });
  afterEach(async () => {
    for (const stream of streams.splice(0)) stream.destroy();
    for (const app of apps.splice(0)) await app.close();
  });

  /** The service over the same data; a second call is the service after a restart. */
  async function start(environment: Record<string, string> = {}): Promise<FastifyInstance> {
    const app = buildApp(configWith(environment), {
      ...store,
      nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
      alertHub: createAlertHub(),
      twitch: { api: {} as TwitchApi, eventSubSecret },
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    return app;
  }

  /** A subscription as Twitch delivers it, signature included. */
  async function deliverSub(app: FastifyInstance, name: string, messageId = `m-${name}`): Promise<void> {
    const body = JSON.stringify({
      subscription: { type: 'channel.subscribe', version: '1', status: 'enabled' },
      event: { user_id: '9', user_login: name.toLowerCase(), user_name: name, broadcaster_user_id: '111', tier: '1000', is_gift: false },
    });
    const timestamp = new Date().toISOString();
    const response = await app.inject({
      method: 'POST',
      url: '/webhooks/twitch',
      headers: {
        'content-type': 'application/json',
        'twitch-eventsub-message-id': messageId,
        'twitch-eventsub-message-timestamp': timestamp,
        'twitch-eventsub-message-signature': `sha256=${createHmac('sha256', eventSubSecret).update(messageId + timestamp + body).digest('hex')}`,
        'twitch-eventsub-message-type': 'notification',
      },
      payload: body,
    });
    expect(response.statusCode).toBe(204);
  }

  /** What an overlay receives in the moments after it connects. */
  async function connectOverlay(app: FastifyInstance): Promise<OverlayAlert[]> {
    const { port } = app.server.address() as AddressInfo;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path: `/overlay/${token}/events` }, resolve).on('error', reject).end();
    });
    streams.push(response);
    let received = '';
    response.setEncoding('utf8').on('data', (chunk: string) => {
      received += chunk;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return received
      .split('\n\n')
      .filter((block) => block.includes('event: alert'))
      .map((block) => JSON.parse(block.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as OverlayAlert);
  }

  const names = (alerts: OverlayAlert[]) =>
    alerts.map((alert) => alert.donorName || alert.headline!.map((part) => part.text).join('').split(' ')[0]);
  const acknowledge = (app: FastifyInstance, id: string) =>
    app.inject({ method: 'POST', url: `/overlay/${token}/alerts/${encodeURIComponent(id)}/shown` });

  it('sends a sub on the next connection, until an overlay has shown it', async () => {
    const app = await start();
    await deliverSub(app, 'Subby');
    const [alert, ...others] = await connectOverlay(app);
    expect(others).toEqual([]);
    expect(alert).toMatchObject({ id: 'twitch-m-Subby', kind: 'sub' });

    // Not shown yet, as when OBS closes again at once: still waiting.
    expect(names(await connectOverlay(app))).toEqual(['Subby']);
    expect((await acknowledge(app, alert!.id)).statusCode).toBe(204);
    expect(await connectOverlay(app)).toEqual([]);
  });

  it('keeps alerts of every kind over a restart, donations first, each in the order they came', async () => {
    const app = await start();
    await deliverSub(app, 'First');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const donation = await paidDonation(store, 'Second');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await deliverSub(app, 'Third');

    const restarted = await start();
    expect(names(await connectOverlay(restarted))).toEqual(['Second', 'First', 'Third']);
    await acknowledge(restarted, donation);
    expect(names(await connectOverlay(restarted))).toEqual(['First', 'Third']);
  });

  it('does not repeat a sub that Twitch delivers twice', async () => {
    const app = await start();
    await deliverSub(app, 'Subby', 'same');
    const [alert] = await connectOverlay(app);
    await acknowledge(app, alert!.id);
    await deliverSub(app, 'Subby', 'same');
    expect(await connectOverlay(app)).toEqual([]);
  });

  it('leaves out kinds that are switched off, then or since', async () => {
    const app = await start({ EVENT_ALERTS: 'follow' });
    await deliverSub(app, 'WhileOff');
    const on = await start();
    expect(await connectOverlay(on)).toEqual([]);
    await deliverSub(on, 'WhileOn');
    expect(await connectOverlay(await start({ EVENT_ALERTS: 'follow' }))).toEqual([]);
    expect(names(await connectOverlay(await start()))).toEqual(['WhileOn']);
  });

  it('never keeps test alerts', async () => {
    const app = await start();
    await app.inject({
      method: 'POST',
      url: `/overlay/${token}/test/event`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'kind=sub&platform=twitch',
    });
    expect(await connectOverlay(app)).toEqual([]);
  });
});

describe('skipping waiting events from the admin page', () => {
  const password = 'correct horse battery staple';
  let store: Store;
  let app: FastifyInstance;
  let cookie: string;
  const skipped: string[] = [];
  let eventSkips = 0;

  async function start(environment: Record<string, string> = {}): Promise<void> {
    store = createInMemoryStore();
    skipped.length = 0;
    eventSkips = 0;
    const alertHub = createAlertHub();
    alertHub.subscribeToSkips((id) => skipped.push(id));
    alertHub.subscribeToEventSkips(() => (eventSkips += 1));
    app = buildApp(configWith({ ADMIN_PASSWORD: password, BANNED_WORDS: 'darn', ...environment }), {
      ...store,
      nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
      alertHub,
      adminSessionSecret: 'a'.repeat(64),
    });
    const response = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ password }).toString(),
    });
    const session = response.cookies.find((candidate) => candidate.name === 'crypto_dono_admin')!;
    cookie = `${session.name}=${session.value}`;
  }
  afterEach(() => app.close());

  const follow = (name: string) => store.eventLog.record({ platform: 'twitch', kind: 'follow', actorName: name }, `twitch-${name}`, true);
  const adminPage = async () => (await app.inject({ method: 'GET', url: '/admin', headers: { cookie } })).body;
  const post = (url: string, headers: Record<string, string> = { cookie }) => app.inject({ method: 'POST', url, headers });
  const waiting = () => store.eventLog.listPendingAlerts('1970-01-01T00:00:00.000Z').map((event) => event.actorName);

  it('lists what is waiting, filtered as on stream, and skips one', async () => {
    await start();
    expect(await adminPage()).toContain('No events are waiting.');
    follow('darn <b>Ann');
    follow('Bob');
    const page = await adminPage();
    expect(page).toContain('**** &lt;b&gt;Ann just followed');
    expect(page).toContain('Bob just followed');

    const response = await post('/admin/events/twitch-Bob/skip');
    expect(response.headers.location).toBe('/admin?notice=event-skipped');
    expect(skipped).toEqual(['twitch-Bob']);
    expect(waiting()).toEqual(['darn <b>Ann']);
  });

  it('skips all waiting events at once, and no donation', async () => {
    await start();
    for (let index = 0; index < 30; index += 1) follow(`Follower${index}`);
    const donation = await paidDonation(store, 'Donor');
    // A long list is cut short rather than filling the page.
    expect(await adminPage()).toContain('and 20 more');

    expect((await post('/admin/events/skip-all')).headers.location).toBe('/admin?notice=events-skipped');
    expect(waiting()).toEqual([]);
    expect(eventSkips).toBe(1);
    expect(store.donations.findByPublicId(donation)?.alertShownAt).toBeNull();
  });

  it('can also empty an open overlay when events are set not to wait', async () => {
    await start({ EVENT_REPLAY_MINUTES: '0' });
    expect(await adminPage()).toContain('action="/admin/events/skip-all"');
  });

  it('needs the admin session', async () => {
    await start();
    follow('Ann');
    for (const url of ['/admin/events/twitch-Ann/skip', '/admin/events/skip-all']) {
      expect((await post(url, {})).headers.location).toBe('/admin/login');
    }
    expect(waiting()).toEqual(['Ann']);
  });
});

describe('how long alerts wait', () => {
  const arrival = new Date('2026-12-01T20:00:00.000Z');
  const minutesLater = (minutes: number) => new Date(arrival.getTime() + minutes * 60_000);

  async function pendingAfter(minutes: number, environment: Record<string, string> = {}): Promise<string[]> {
    const config = configWith(environment);
    const store = createInMemoryStore(() => arrival);
    await paidDonation(store, 'Donor');
    store.eventLog.record({ platform: 'twitch', kind: 'follow', actorName: 'Follower' }, 'twitch-1', true);
    return createPendingAlerts({
      donations: store.donations,
      eventLog: store.eventLog,
      presentAlert: createAlertPresenter({ bannedWords: [], messageMinAmountMinor: 0, speechMinAmountMinor: 0, speechTemplate: null }),
      presentEvent: createEventPresenter(config.events, createBannedWordFilter([])),
      replay: config.replay,
    })
      .list(minutesLater(minutes))
      .map((alert) => alert.kind ?? 'donation');
  }

  it.each([
    [60, {}, ['donation', 'follow']],
    [61, {}, ['donation']],
    [24 * 60, {}, ['donation']],
    [24 * 60 + 1, {}, []],
    [61, { EVENT_REPLAY_MINUTES: '120', DONATION_REPLAY_MINUTES: '30' }, ['follow']],
    [0, { EVENT_REPLAY_MINUTES: '0' }, ['donation']],
    [0, { DONATION_REPLAY_MINUTES: '0' }, ['follow']],
  ])('after %i minutes with %o', async (minutes, environment, expected) => {
    expect(await pendingAfter(minutes, environment)).toEqual(expected);
  });
});
