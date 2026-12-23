import type { Browser } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { launchBrowser, openOverlay, silentWav, type Overlay } from './overlay-harness.ts';

describe('overlay alert queue', () => {
  let browser: Browser;
  let overlay: Overlay | undefined;
  beforeAll(async () => {
    browser = await launchBrowser();
  });
  afterAll(() => browser?.close());
  afterEach(async () => {
    await overlay?.close();
    overlay = undefined;
  });

  describe('order', () => {
    it('shows alerts that arrive together one at a time, oldest first, and acknowledges each', async () => {
      overlay = await openOverlay(browser);
      const names = ['Ann', 'Bob', 'Cleo'];
      const ids: string[] = [];
      for (const name of names) ids.push(await overlay.paidDonation(name));
      names.forEach((name, index) => overlay!.publish(ids[index]!, name));

      await overlay.waitUntilShown(...names);
      await overlay.waitUntilIdle();
      // Each card is gone before the next one comes.
      expect((await overlay.actions()).map((action) => `${action.type} ${action.text.split(' ')[0]}`)).toEqual(
        names.flatMap((name) => [`shown ${name}`, `removed ${name}`]),
      );
      expect(ids.map(overlay.isAcknowledged)).toEqual([true, true, true]);
    });

    it('acknowledges an alert only after it has been on screen', async () => {
      overlay = await openOverlay(browser, { durationMs: 1500 });
      const id = await overlay.paidDonation('Ann');
      overlay.publish(id, 'Ann');
      await overlay.waitUntilShown('Ann');
      expect(overlay.isAcknowledged(id)).toBe(false);
      await overlay.waitUntilIdle();
      expect(overlay.isAcknowledged(id)).toBe(true);
    });
  });

  describe('donations and events', () => {
    const eventCard = (name: string) => ({ kind: 'follow', headline: [{ text: `${name} just followed`, emphasis: false }], durationMs: 1000 }) as const;

    it('shows a new donation before the events that are waiting, without interrupting one', async () => {
      overlay = await openOverlay(browser);
      overlay.publish('raid', '', { ...eventCard('Raider'), kind: 'raid' });
      for (let index = 0; index < 300; index += 1) overlay.publish(`sub-${index}`, '', eventCard(`Sub${index}`));
      await overlay.waitUntilShown('Raider');
      overlay.publish('d1', 'Ann');
      overlay.publish('d2', '', { kind: 'sound', headline: [{ text: 'Bob played Horn', emphasis: false }], durationMs: 300 });
      await overlay.waitUntilShown('Raider', 'Ann', 'Bob', 'Sub0', 'Sub1');
      const [raiderShown, raiderRemoved] = await overlay.actions();
      expect(raiderRemoved!.at - raiderShown!.at).toBeGreaterThan(1000);
    });

    it('drops every waiting event at once, but no donation, nor the event on screen', async () => {
      overlay = await openOverlay(browser);
      overlay.publish('raid', '', eventCard('Raider'));
      overlay.publish('sub', '', eventCard('Sub'));
      overlay.publish('d1', 'Ann');
      await overlay.waitUntilShown('Raider');
      overlay.skipWaitingEvents();
      await overlay.waitUntilShown('Raider', 'Ann');
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Raider', 'Ann']);
      const [raiderShown, raiderRemoved] = await overlay.actions();
      expect(raiderRemoved!.at - raiderShown!.at).toBeGreaterThan(1000);
    });
  });

  describe('skip', () => {
    it('drops an alert that is still waiting', async () => {
      overlay = await openOverlay(browser, { durationMs: 1000 });
      for (const name of ['Ann', 'Bob', 'Cleo']) overlay.publish(name, name);
      await overlay.waitUntilShown('Ann');
      overlay.skip('Bob');
      await overlay.waitUntilShown('Ann', 'Cleo');
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Ann', 'Cleo']);
    });

    it('cuts short the alert on screen and goes on with the next', async () => {
      overlay = await openOverlay(browser, { durationMs: 20_000 });
      overlay.publish('long', 'Ann');
      overlay.publish('next', 'Bob');
      await overlay.waitUntilShown('Ann');
      overlay.skip('long');
      // Well within Ann's 20 seconds.
      await expect.poll(() => overlay!.shown(), { timeout: 5000 }).toEqual(['Ann', 'Bob']);
    });
  });

  describe('replay', () => {
    it('shows an alert once however often it is sent, but again when replayed on purpose', async () => {
      overlay = await openOverlay(browser);
      overlay.publish('a', 'Ann');
      overlay.publish('a', 'Ann');
      await overlay.waitUntilShown('Ann');
      await overlay.waitUntilIdle();
      overlay.publish('a', 'Ann');
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Ann']);

      overlay.publish('a', 'Ann', { replay: true });
      await overlay.waitUntilShown('Ann', 'Ann');
    });
  });

  describe('speech', () => {
    it('keeps the card up until the voice has finished', async () => {
      overlay = await openOverlay(browser, { synthesize: async () => silentWav(1500) });
      const id = await overlay.paidDonation('Ann');
      overlay.publish(id, 'Ann', { speak: true });
      await overlay.waitUntilShown('Ann');
      await overlay.waitUntilIdle();
      const [shown, removed] = await overlay.actions();
      // 1.2 s before the voice, 1.5 s of voice and 1 s after it, against 0.3 s without.
      expect(removed!.at - shown!.at).toBeGreaterThan(3500);
    });

    it('shows the alert, and the next one, when speech fails', async () => {
      overlay = await openOverlay(browser, {
        synthesize: async () => {
          throw new Error('Piper is down');
        },
      });
      const ids = [await overlay.paidDonation('Ann'), await overlay.paidDonation('Bob')];
      overlay.publish(ids[0]!, 'Ann', { speak: true });
      overlay.publish(ids[1]!, 'Bob');
      await overlay.waitUntilShown('Ann', 'Bob');
      await overlay.waitUntilIdle();
      expect(ids.map(overlay.isAcknowledged)).toEqual([true, true]);
    });
  });

  it('goes on with the next alert when one cannot be shown', async () => {
    overlay = await openOverlay(browser);
    const next = await overlay.paidDonation('Bob');
    overlay.publish('broken', 'Ann', { headline: 5 as never });
    overlay.publish(next, 'Bob');
    await overlay.waitUntilShown('Bob');
    await overlay.waitUntilIdle();
    expect(overlay.isAcknowledged(next)).toBe(true);
  });

  describe('reconnect', () => {
    it('shows subs and other events that were missed, after the donations, once', async () => {
      overlay = await openOverlay(browser);
      await overlay.stopServer();
      const event = (kind: 'sub' | 'follow', actorName: string) =>
        overlay!.eventLog.record({ platform: 'twitch', kind, actorName }, `twitch-${actorName}`, true);
      event('sub', 'Subby');
      await overlay.page.waitForTimeout(5);
      await overlay.paidDonation('Donor');
      await overlay.page.waitForTimeout(5);
      event('follow', 'Follower');
      await overlay.startServerAgain();
      await expect
        .poll(async () => (await overlay!.actions()).filter((action) => action.type === 'shown').map((action) => action.text), { timeout: 30_000 })
        .toEqual([expect.stringContaining('Donor'), expect.stringContaining('Subby'), expect.stringContaining('Follower')]);
      await expect.poll(() => overlay!.eventLog.listPendingAlerts('1970-01-01T00:00:00.000Z'), { timeout: 15_000 }).toEqual([]);

      await overlay.stopServer();
      await overlay.startServerAgain();
      await overlay.waitUntilConnected();
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toHaveLength(3);
    });

    it('acknowledges again, without showing again, when the server missed it the first time', async () => {
      overlay = await openOverlay(browser);
      await overlay.page.route('**/shown', (route) => route.abort());
      const id = await overlay.paidDonation('Ann');
      overlay.publish(id, 'Ann');
      await overlay.waitUntilShown('Ann');
      await overlay.waitUntilIdle();
      expect(overlay.isAcknowledged(id)).toBe(false);

      await overlay.page.unroute('**/shown');
      await overlay.stopServer();
      await overlay.startServerAgain();
      await expect.poll(() => overlay!.isAcknowledged(id), { timeout: 15_000 }).toBe(true);
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Ann']);
    });

    it('does not show an alert twice when the connection drops while it is on screen', async () => {
      overlay = await openOverlay(browser, { durationMs: 6000 });
      const id = await overlay.paidDonation('Ann');
      overlay.publish(id, 'Ann');
      await overlay.waitUntilShown('Ann');
      await overlay.stopServer();
      // Not acknowledged yet, so the server sends it again.
      await overlay.startServerAgain();
      await overlay.waitUntilConnected();
      expect(overlay.isAcknowledged(id)).toBe(false);
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Ann']);
      expect(overlay.isAcknowledged(id)).toBe(true);
    });

    it('shows what was missed while the server was away, once, and nothing it already showed', async () => {
      overlay = await openOverlay(browser);
      const before = await overlay.paidDonation('Before');
      overlay.publish(before, 'Before');
      await overlay.waitUntilShown('Before');
      await overlay.waitUntilIdle();

      await overlay.stopServer();
      const missed = [await overlay.paidDonation('First'), await overlay.paidDonation('Second')];
      await overlay.startServerAgain();

      await overlay.waitUntilShown('Before', 'First', 'Second');
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Before', 'First', 'Second']);
      expect(missed.map(overlay.isAcknowledged)).toEqual([true, true]);

      // A second reconnect has nothing left to show.
      await overlay.stopServer();
      await overlay.startServerAgain();
      await overlay.waitUntilConnected();
      await overlay.waitUntilIdle();
      expect(await overlay.shown()).toEqual(['Before', 'First', 'Second']);
    });
  });
});
