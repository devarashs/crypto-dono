import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAlertHub } from '../../src/alerts/alert-hub.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createInMemoryStore } from '../support/in-memory-store.ts';
import { paidDonation } from '../support/paid-donation.ts';
import { launchBrowser } from './overlay-harness.ts';

const token = 'overlay-token-for-tests-0123456789';
const goal = { title: 'New <b>mic</b>', targetMinor: 2000, currency: 'usd', startsOn: '2026-01-01' };

describe('goal overlay', () => {
  let browser: Browser;
  let app: FastifyInstance;
  let page: Page;
  let store: ReturnType<typeof createInMemoryStore>;
  const problems: string[] = [];
  beforeAll(async () => {
    browser = await launchBrowser();
  });
  afterAll(() => browser?.close());

  beforeEach(async () => {
    store = createInMemoryStore();
    problems.length = 0;
    app = buildApp(
      loadConfig({
        PUBLIC_BASE_URL: 'http://localhost',
        NOWPAYMENTS_API_KEY: 'k',
        NOWPAYMENTS_IPN_SECRET: 's',
        OVERLAY_TOKEN: token,
        LOG_LEVEL: 'fatal',
      }),
      {
        ...store,
        nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
        alertHub: createAlertHub(),
      },
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    page = await browser.newPage({ viewport: { width: 600, height: 120 } });
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('console', (message) => {
      // Browsers ask for an icon that the service does not have; OBS does not.
      if (message.type() === 'error' && !message.location().url.endsWith('/favicon.ico')) problems.push(message.text());
    });
  });
  afterEach(async () => {
    await page.close();
    await app.close();
  });

  const open = () => page.goto(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/overlay/${token}/goal`);
  const text = async () => (await page.locator('#goal').innerText()).replace(/\s+/g, ' ').trim();
  const waitForText = (expected: string) => expect.poll(text, { timeout: 10_000 }).toBe(expected);
  /** How much of the track is filled, 0 to 1, once the bar has stopped moving. */
  const waitForFill = (expected: number) =>
    expect
      .poll(
        async () => {
          const [fill, track] = await Promise.all([page.locator('#goal-fill').boundingBox(), page.locator('#goal-track').boundingBox()]);
          return (fill?.width ?? 0) / (track!.width - 2);
        },
        { timeout: 10_000 },
      )
      .toBeCloseTo(expected, 2);

  it('follows donations and refunds without a reload', async () => {
    store.goals.save(goal);
    await open();
    await waitForText('New <b>mic</b> 0% $0.00 of $20.00');

    const publicId = await paidDonation(store, 'Ann');
    await waitForText('New <b>mic</b> 25% $5.00 of $20.00');
    await waitForFill(0.25);
    expect(await page.locator('#goal-track').getAttribute('aria-valuenow')).toBe('25');

    const donation = store.donations.findByPublicId(publicId)!;
    store.donations.applyPaymentUpdate(
      publicId,
      {
        status: 'refunded',
        paymentId: donation.nowpaymentsPaymentId!,
        invoiceId: null,
        payCurrency: 'ltc',
        parentPaymentId: null,
        priceAmount: '5',
        priceCurrency: 'usd',
        payAmount: '1',
        actuallyPaid: '1',
      },
      'confirmed',
    );
    await waitForText('New <b>mic</b> 0% $0.00 of $20.00');
    await waitForFill(0);
    expect(problems).toEqual([]);
  });

  it('fills the bar once when more than the goal is raised, and fits the source', async () => {
    store.goals.save({ ...goal, title: 'A title that is far too long to fit on one line here!!!', targetMinor: 400 });
    await paidDonation(store, 'Ann');
    await open();
    await expect.poll(() => page.locator('#goal-percent').innerText(), { timeout: 10_000 }).toBe('125%');
    await waitForFill(1);
    expect(await page.locator('.goal--reached').count()).toBe(1);
    for (const part of ['#goal', '#goal-percent', '#goal-track', '.goal__amounts']) {
      const box = (await page.locator(part).boundingBox())!;
      expect(box.x + box.width, part).toBeLessThanOrEqual(600);
      expect(box.y + box.height, part).toBeLessThanOrEqual(120);
    }
  });

  it('is empty until a goal is set, and again once it is removed', async () => {
    await open();
    await page.waitForLoadState('networkidle').catch(() => {});
    expect(await page.locator('#goal').isVisible()).toBe(false);
    store.goals.save(goal);
    await expect.poll(() => page.locator('#goal').isVisible(), { timeout: 10_000 }).toBe(true);
    store.goals.remove();
    await expect.poll(() => page.locator('#goal').isVisible(), { timeout: 10_000 }).toBe(false);
  });

  it('keeps the last amounts on screen while the server cannot be reached', async () => {
    store.goals.save(goal);
    await open();
    await waitForText('New <b>mic</b> 0% $0.00 of $20.00');
    await page.route('**/goal.json', (route) => route.abort());
    await page.waitForTimeout(3500);
    expect(await text()).toBe('New <b>mic</b> 0% $0.00 of $20.00');
  });
});
