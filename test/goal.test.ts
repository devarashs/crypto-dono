import { beforeEach, describe, expect, it } from 'vitest';
import { migrations, applyMigrations, openDatabase } from '../src/database.ts';
import type { DonationStatus } from '../src/donations/donation-repository.ts';
import { goalPercent, validateGoalForm } from '../src/donations/goal.ts';
import { DatabaseSync } from 'node:sqlite';
import { createInMemoryStore } from './support/in-memory-store.ts';

const goal = { title: 'New microphone', targetMinor: 50_000, currency: 'usd', startsOn: '2026-10-02' };

describe('goal progress', () => {
  let store: ReturnType<typeof createInMemoryStore>;
  let clock: Date;
  beforeEach(() => {
    clock = new Date('2026-10-02T12:00:00.000Z');
    store = createInMemoryStore(() => clock);
  });

  function donate(amountMinor: number, options: { donorName?: string; currency?: string; listed?: boolean } = {}): string {
    return store.donations.create({
      donorName: options.donorName ?? 'Ann',
      message: '',
      amountMinor,
      currency: options.currency ?? 'usd',
      showOnLeaderboard: options.listed ?? true,
    }).publicId;
  }
  /** Reports a payment of `received`, in whole units, towards a donation. */
  function pay(publicId: string, received: number, options: { status?: DonationStatus; id?: string; currency?: string; parent?: string } = {}) {
    store.donations.applyPaymentUpdate(
      publicId,
      {
        status: options.status ?? 'finished',
        paymentId: options.id ?? `p-${publicId}`,
        invoiceId: null,
        payCurrency: 'ltc',
        parentPaymentId: options.parent ?? null,
        priceAmount: String(received),
        priceCurrency: options.currency ?? 'usd',
        payAmount: '1',
        actuallyPaid: '1',
      },
      'confirmed',
    );
  }
  const raised = () => store.goals.progress()?.raisedMinor;

  it('is null until a goal is set and after it is removed', () => {
    expect(store.goals.progress()).toBeNull();
    store.goals.save(goal);
    expect(store.goals.progress()).toEqual({ ...goal, raisedMinor: 0 });
    store.goals.remove();
    expect(store.goals.progress()).toBeNull();
  });

  it('keeps one goal: saving again replaces it', () => {
    store.goals.save(goal);
    store.goals.save({ ...goal, title: 'New camera', targetMinor: 90_000 });
    expect(store.goals.progress()).toMatchObject({ title: 'New camera', targetMinor: 90_000 });
  });

  it('counts what was received, not what was asked for', () => {
    store.goals.save(goal);
    donate(10_000); // Never paid.
    pay(donate(10_000), 40);
    expect(raised()).toBe(4000);
  });

  it('counts anonymous and unlisted donations', () => {
    store.goals.save(goal);
    pay(donate(500, { donorName: 'Anonymous' }), 5);
    pay(donate(700, { listed: false }), 7);
    expect(raised()).toBe(1200);
  });

  it('goes down when a donation is refunded, wholly or in part', () => {
    store.goals.save(goal);
    pay(donate(2000), 20);
    const twice = donate(3000);
    pay(twice, 10, { id: 'first', status: 'partially_paid' });
    pay(twice, 20, { id: 'second' });
    expect(raised()).toBe(5000);
    pay(twice, 20, { id: 'second', status: 'refunded' });
    expect(raised()).toBe(3000);
    pay(twice, 10, { id: 'first', status: 'refunded' });
    expect(raised()).toBe(2000);
  });

  it('leaves out a repeat deposit, as the boards do', () => {
    store.goals.save(goal);
    const id = donate(2000);
    pay(id, 20, { id: 'first' });
    pay(id, 20, { id: 'again', parent: 'first' });
    expect(raised()).toBe(2000);
  });

  it('counts from midnight UTC on the start date', () => {
    store.goals.save(goal);
    clock = new Date('2026-10-01T23:59:59.999Z');
    pay(donate(100), 1);
    expect(raised()).toBe(0);
    clock = new Date('2026-10-02T00:00:00.000Z');
    pay(donate(200), 2);
    expect(raised()).toBe(200);
  });

  it('counts only its own currency', () => {
    store.goals.save(goal);
    pay(donate(500, { currency: 'eur' }), 5, { currency: 'eur' });
    expect(raised()).toBe(0);
    expect(store.goals.donationCurrencies()).toEqual(['eur']);
  });

  it('matches the payments in the ledger', () => {
    store.goals.save(goal);
    for (let index = 1; index <= 12; index += 1) {
      const id = donate(index * 100);
      pay(id, index / 2, { id: `${index}-a`, status: 'partially_paid' });
      pay(id, index / 2, { id: `${index}-b`, status: index % 3 === 0 ? 'waiting' : 'finished' });
      if (index % 4 === 0) pay(id, index / 2, { id: `${index}-a`, status: 'refunded' });
    }
    const ledger = store.database
      .prepare(`SELECT SUM(CAST(price_amount AS REAL) * 100) AS total FROM payments WHERE status IN ('partially_paid', 'finished')`)
      .get() as { total: number };
    expect(raised()).toBe(ledger.total);
  });

  it('is reached at exactly 100%, never by rounding', () => {
    expect(goalPercent({ raisedMinor: 49_999, targetMinor: 50_000 })).toBe(99);
    expect(goalPercent({ raisedMinor: 50_000, targetMinor: 50_000 })).toBe(100);
    expect(goalPercent({ raisedMinor: 75_000, targetMinor: 50_000 })).toBe(150);
  });
});

describe('the goal migration', () => {
  it('leaves the donations of a version 15 database as they were', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, migrations.filter((migration) => migration.version <= 15));
    database.exec(`INSERT INTO donations (public_id, donor_name, amount_minor, currency, created_at, updated_at)
                   VALUES ('d', 'Ann', 500, 'usd', 't', 't')`);
    const before = database.prepare('SELECT * FROM donations').all();
    applyMigrations(database, migrations);
    expect(database.prepare('SELECT * FROM donations').all()).toEqual(before);
    expect(database.prepare('SELECT COUNT(*) AS goals FROM donation_goal').get()).toEqual({ goals: 0 });
  });

  it('allows one goal at most', () => {
    const insert = openDatabase(':memory:').prepare(
      `INSERT INTO donation_goal (id, title, target_minor, currency, starts_on, updated_at) VALUES (?, 't', 1, 'usd', 'd', 't')`,
    );
    insert.run(1);
    expect(() => insert.run(2)).toThrow(/CHECK/);
  });
});

describe('validateGoalForm', () => {
  const valid = { title: 'New microphone', target: '500', currency: 'usd', startsOn: '2026-10-02' };

  it('accepts a goal, cleaning up the title', () => {
    expect(validateGoalForm({ ...valid, title: '  New\u202E \n microphone ' }, ['usd'])).toEqual({ ok: true, goal });
  });

  it.each([
    ['title', ''],
    ['title', 'x'.repeat(61)],
    ['target', '0'],
    ['target', '-5'],
    ['target', '1.234'],
    ['target', 'lots'],
    ['currency', 'eur'],
    ['startsOn', ''],
    ['startsOn', '2026-02-30'],
    ['startsOn', '02/10/2026'],
  ])('refuses %s "%s" and keeps what was typed', (field, value) => {
    const result = validateGoalForm({ ...valid, [field]: value }, ['usd']);
    expect(result).toMatchObject({ ok: false, values: { ...valid, [field]: value } });
    expect(Object.keys((result as { errors: object }).errors)).toEqual([field]);
  });

  it('survives a body of any shape', () => {
    for (const body of [undefined, null, 'x', { title: ['a', 'b'] }]) expect(validateGoalForm(body, ['usd']).ok).toBe(false);
  });
});
