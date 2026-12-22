/**
 * The real overlay page in a real browser, fed by the real server, so the tests
 * see what a viewer would see. OBS's Browser Source is Chromium, and plays sound
 * without waiting for a click; the browser here is set up the same way.
 */
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { chromium, type Browser, type Page } from 'playwright';
import { expect } from 'vitest';
import { createAlertHub, type AlertHub, type OverlayAlert } from '../../src/alerts/alert-hub.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createAlertSpeech } from '../../src/tts/alert-speech.ts';
import { createInMemoryStore } from '../support/in-memory-store.ts';

const token = 'overlay-token-for-tests-0123456789';

/** `BROWSER_CHANNEL=msedge` (or chrome) uses an installed browser instead of Playwright's own. */
export function launchBrowser(): Promise<Browser> {
  const channel = process.env['BROWSER_CHANNEL'];
  return chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required'],
    ...(channel !== undefined && channel !== '' && { channel }),
  });
}

/** Something the page did, in the order it did it. */
export type OverlayAction = { readonly type: 'shown' | 'removed'; readonly text: string; readonly at: number };

export type Overlay = Awaited<ReturnType<typeof openOverlay>>;

/**
 * @param options.durationMs How long a donation stays up. Below what .env allows,
 *   to keep the tests short.
 * @param options.synthesize Turns speech on, with this in place of Piper.
 */
export async function openOverlay(
  browser: Browser,
  options: { durationMs?: number; synthesize?: (text: string) => Promise<Buffer> } = {},
) {
  const store = createInMemoryStore();
  const loaded = loadConfig({
    PUBLIC_BASE_URL: 'http://localhost',
    NOWPAYMENTS_API_KEY: 'k',
    NOWPAYMENTS_IPN_SECRET: 's',
    OVERLAY_TOKEN: token,
    LOG_LEVEL: 'fatal',
    ALERT_SOUND: 'none',
    ...(options.synthesize !== undefined && { TTS_URL: 'http://localhost:1' }),
  });
  const config = { ...loaded, alert: { ...loaded.alert, durationMs: options.durationMs ?? 300 } };

  let app: FastifyInstance;
  let alertHub: AlertHub;
  async function startServer(port: number): Promise<number> {
    alertHub = createAlertHub();
    app = buildApp(config, {
      donations: store.donations,
      leaderboard: store.leaderboard,
      connections: store.connections,
      eventLog: store.eventLog,
      nowPayments: { createInvoice: async () => ({ invoiceId: '1', invoiceUrl: 'https://nowpayments.io/x' }) },
      alertHub,
      ...(options.synthesize !== undefined && { alertSpeech: createAlertSpeech({ synthesize: options.synthesize }) }),
    });
    await app.listen({ host: '127.0.0.1', port });
    return (app.server.address() as AddressInfo).port;
  }

  const port = await startServer(0);
  const page: Page = await browser.newPage();
  await page.addInitScript(recordActions);
  const url = `http://127.0.0.1:${port}/overlay/${token}`;
  await page.goto(url);

  const overlay = {
    page,
    donations: store.donations,
    eventLog: store.eventLog,

    /** A paid donation, waiting to be shown; nothing is sent to the overlay. */
    paidDonation(donorName: string): string {
      const { publicId } = store.donations.create({ donorName, message: '', amountMinor: 500, currency: 'usd' });
      store.donations.applyPaymentUpdate(
        publicId,
        { status: 'finished', paymentId: `p-${donorName}`, invoiceId: null, payCurrency: 'ltc', actuallyPaid: '1' },
        'confirmed',
      );
      return publicId;
    },

    publish(id: string, donorName: string, extra: Partial<OverlayAlert> = {}): void {
      alertHub.publish({ id, donorName, message: '', amount: '$5.00', speak: false, ...extra });
    },

    skip: (id: string) => alertHub.skip(id),

    isAcknowledged: (id: string) => store.donations.findByPublicId(id)?.alertShownAt != null,

    actions: () => page.evaluate(() => (globalThis as unknown as { overlayActions: OverlayAction[] }).overlayActions),

    /** Names in the order their cards appeared. */
    async shown(): Promise<string[]> {
      return (await overlay.actions()).filter((action) => action.type === 'shown').map((action) => action.text.split(' ')[0]!);
    },

    async waitUntilShown(...names: string[]): Promise<void> {
      await expect.poll(() => overlay.shown(), { timeout: 15_000 }).toEqual(names);
    },

    /** Resolves once the last card is gone and the queue has had time to show another. */
    async waitUntilIdle(): Promise<void> {
      await expect.poll(() => page.locator('.alert-card').count(), { timeout: 15_000 }).toBe(0);
      await page.waitForTimeout(1000);
      expect(await page.locator('.alert-card').count()).toBe(0);
    },

    waitUntilConnected: () => expect.poll(() => alertHub.subscriberCount, { timeout: 15_000 }).toBe(1),

    stopServer: () => app.close(),
    /** The same address and data, as after a restart or deploy. */
    startServerAgain: () => startServer(port),

    async close(): Promise<void> {
      await page.close();
      await app.close();
    },
  };
  await overlay.waitUntilConnected();
  return overlay;
}

/** Runs in the page, before its own script: notes each card as it comes and goes. */
function recordActions(): void {
  const actions: { type: string; text: string; at: number }[] = [];
  Object.assign(globalThis, { overlayActions: actions });
  const page = globalThis as unknown as {
    document: { addEventListener(type: string, listener: () => void): void; getElementById(id: string): unknown };
    MutationObserver: new (
      callback: (records: { addedNodes: Iterable<{ textContent: string }>; removedNodes: Iterable<{ textContent: string }> }[]) => void,
    ) => { observe(target: unknown, options: object): void };
  };
  page.document.addEventListener('DOMContentLoaded', () => {
    new page.MutationObserver((records) => {
      for (const record of records) {
        for (const card of record.addedNodes) actions.push({ type: 'shown', text: card.textContent, at: performance.now() });
        for (const card of record.removedNodes) actions.push({ type: 'removed', text: card.textContent, at: performance.now() });
      }
    }).observe(page.document.getElementById('alert-stage'), { childList: true });
  });
}

/** Silence as a WAV file, standing in for speech. */
export function silentWav(milliseconds: number): Buffer {
  const sampleRate = 8000;
  const samples = Math.round((sampleRate * milliseconds) / 1000);
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34); // 8-bit, where 128 is silence
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
}
