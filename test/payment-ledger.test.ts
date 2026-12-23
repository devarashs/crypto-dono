import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { applyMigrations, migrations, openDatabase, type Database } from '../src/database.ts';
import {
  createDonationRepository,
  type DonationRepository,
  type DonationStatus,
  type PaymentUpdate,
} from '../src/donations/donation-repository.ts';

/** $100 costs 2 LTC. */
function report(paymentId: string, status: DonationStatus, actuallyPaid: string | null, more: Partial<PaymentUpdate> = {}): PaymentUpdate {
  return {
    paymentId,
    status,
    actuallyPaid,
    parentPaymentId: null,
    invoiceId: null,
    payCurrency: 'ltc',
    priceAmount: '100',
    priceCurrency: 'usd',
    payAmount: '2',
    ...more,
  };
}
const create = (donations: DonationRepository) =>
  donations.create({ donorName: 'Ann', message: '', amountMinor: 10_000, currency: 'usd' }).publicId;

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest]));
}

describe('payments in any order', () => {
  it.each<[string, PaymentUpdate[], DonationStatus, number | null, number]>([
    ['two partial payments and a repeat deposit',
      [
        report('a', 'confirmed', '0.5'), report('a', 'partially_paid', '0.5'), report('b', 'sending', '1'),
        report('b', 'partially_paid', '1'), report('c', 'finished', '2', { parentPaymentId: 'a' }), report('a', 'waiting', '0'),
      ], 'partially_paid', 7_500, 1],
    ['an abandoned coin, then a paid one',
      [report('a', 'waiting', '0'), report('a', 'expired', '0'), report('b', 'waiting', '0'), report('b', 'confirmed', '2'), report('b', 'finished', '2')],
      'finished', 10_000, 1],
    ['a valid payment and a refunded one',
      [report('a', 'confirmed', '1'), report('a', 'finished', '1'), report('b', 'finished', '1'), report('b', 'refunded', '1'), report('b', 'waiting', '0')],
      'finished', 5_000, 1],
    ['a finished payment and its late expiry',
      [report('a', 'waiting', '0'), report('a', 'confirmed', '1'), report('a', 'finished', '1'), report('a', 'expired', '0')], 'finished', 5_000, 1],
    ['a partial payment that had expired',
      [report('a', 'waiting', '0'), report('a', 'expired', '0'), report('a', 'partially_paid', '1'), report('a', 'failed', '0')],
      'partially_paid', 5_000, 1],
    ['a refund and a late expiry',
      [report('a', 'finished', '1'), report('a', 'refunded', '1'), report('a', 'expired', '0')], 'refunded', null, 1],
    ['two failures', [report('a', 'waiting', '0'), report('a', 'failed', '0'), report('b', 'expired', '0'), report('b', 'waiting', '0')], 'failed', null, 0],
  ])('%s end the same, with at most one alert', (_label, updates, status, creditedMinor, alerts) => {
    const donations = createDonationRepository(openDatabase(':memory:'));
    for (const order of permutations(updates)) {
      const publicId = create(donations);
      const own = (id: string) => `${publicId}-${id}`;
      let fired = 0;
      // Each delivered twice, as NOWPayments may.
      for (const update of order.flatMap((item) => [item, item])) {
        const parentPaymentId = update.parentPaymentId === null ? null : own(update.parentPaymentId);
        const result = donations.applyPaymentUpdate(publicId, { ...update, paymentId: own(update.paymentId), parentPaymentId }, 'confirmed');
        if (result.outcome === 'applied' && result.alertTriggered) fired += 1;
      }
      const sequence = order.map((update) => `${update.paymentId}:${update.status}`).join(' ');
      expect({ sequence, fired }).toEqual({ sequence, fired: alerts });
      const { status: actualStatus, creditedMinor: actualCredit } = donations.findByPublicId(publicId)!;
      // Equal progress (failed, expired) goes to whichever was seen first.
      const expectedStatus = status === 'failed' ? expect.stringMatching(/failed|expired/) : status;
      expect({ sequence, status: actualStatus, credited: actualCredit }).toEqual({ sequence, status: expectedStatus, credited: creditedMinor });
    }
  });
});

it('refuses a payment that belongs to another donation', () => {
  const donations = createDonationRepository(openDatabase(':memory:'));
  const [first, second] = [create(donations), create(donations)];
  donations.applyPaymentUpdate(first, report('a', 'finished', '2'), 'confirmed');
  expect(donations.applyPaymentUpdate(second, report('a', 'finished', '2'), 'confirmed')).toMatchObject({ outcome: 'invoice-mismatch' });
  expect(donations.findByPublicId(second)).toMatchObject({ status: 'created', creditedMinor: null });
});

it('leaves an alert to the payment that earns it, not to a repeat deposit', () => {
  const donations = createDonationRepository(openDatabase(':memory:'));
  const publicId = create(donations);
  donations.applyPaymentUpdate(publicId, report('a', 'confirmed', '2'), 'finished');
  // The streamer has since lowered ALERT_ON_STATUS.
  donations.applyPaymentUpdate(publicId, report('b', 'finished', '1', { parentPaymentId: 'a' }), 'confirmed');
  expect(donations.findByPublicId(publicId)?.alertTriggeredAt).toBeNull();
  expect(donations.applyPaymentUpdate(publicId, report('a', 'finished', '2'), 'confirmed')).toMatchObject({ alertTriggered: true });
});

describe('upgrading a populated database', () => {
  const before = migrations.filter((migration) => migration.version <= 13);

  function populated(): Database {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, before);
    const insert = database.prepare(`
      INSERT INTO donations (public_id, donor_name, amount_minor, currency, status, nowpayments_payment_id, pay_currency,
                             actually_paid, credited_minor, alert_triggered_at, created_at, updated_at)
      VALUES (?, 'Ann', 10000, 'usd', ?, ?, 'ltc', ?, ?, ?, 'c', 'u')`);
    insert.run('unpaid', 'created', null, null, null, null);
    insert.run('waiting', 'waiting', 'p1', '0', 0, null);
    insert.run('finished', 'finished', 'p2', '2', 10_000, 't');
    insert.run('partial', 'partially_paid', 'p3', '1', 5_000, 't');
    insert.run('unknown', 'partially_paid', 'p4', '1', null, 't');
    insert.run('refunded', 'refunded', 'p5', '2', 10_000, 't');
    insert.run('expired', 'expired', 'p6', '0', null, null);
    return database;
  }
  const donationRows = (database: Database) => database.prepare('SELECT * FROM donations ORDER BY id').all();

  it('gives every known payment a row and changes no donation', () => {
    const database = populated();
    const donationsBefore = donationRows(database);
    applyMigrations(database, migrations);
    expect(donationRows(database)).toEqual(donationsBefore);
    expect(database.prepare('SELECT payment_id, status, actually_paid, carried_minor FROM payments ORDER BY payment_id').all()).toEqual([
      { payment_id: 'p1', status: 'waiting', actually_paid: '0', carried_minor: 0 },
      { payment_id: 'p2', status: 'finished', actually_paid: '2', carried_minor: 10_000 },
      { payment_id: 'p3', status: 'partially_paid', actually_paid: '1', carried_minor: 5_000 },
      { payment_id: 'p4', status: 'partially_paid', actually_paid: '1', carried_minor: null },
      { payment_id: 'p5', status: 'refunded', actually_paid: '2', carried_minor: 10_000 },
      { payment_id: 'p6', status: 'expired', actually_paid: '0', carried_minor: null },
    ]);
  });

  it('keeps earlier credit when callbacks repeat without amounts, and adds new payments to it, without a new alert', () => {
    const database = populated();
    applyMigrations(database, migrations);
    const donations = createDonationRepository(database);
    const bare = { priceAmount: null, payAmount: null, actuallyPaid: null };
    for (const [publicId, id, status, credited] of [['finished', 'p2', 'finished', 10_000], ['partial', 'p3', 'partially_paid', 5_000]] as const) {
      expect(donations.applyPaymentUpdate(publicId, report(id, status, null, bare), 'confirmed')).toMatchObject({
        alertTriggered: false,
        donation: { creditedMinor: credited },
      });
    }
    expect(donations.applyPaymentUpdate('partial', report('new', 'finished', '0.5'), 'confirmed')).toMatchObject({
      alertTriggered: false,
      donation: { creditedMinor: 7_500 },
    });
    expect(donations.applyPaymentUpdate('unknown', report('p4', 'partially_paid', '1'), 'confirmed')).toMatchObject({
      alertTriggered: false,
      donation: { creditedMinor: 5_000 },
    });
  });
});

describe('after going back to an earlier version and forward again', () => {
  /** What the earlier version writes: the donation only, whichever payment it was about. */
  function earlierVersionWrites(database: Database, publicId: string, paymentId: string, status: string, paid: string, credited: number | null) {
    database
      .prepare('UPDATE donations SET status = ?, nowpayments_payment_id = ?, actually_paid = ?, credited_minor = ? WHERE public_id = ?')
      .run(status, paymentId, paid, credited, publicId);
    applyMigrations(database, migrations);
  }

  it('takes over progress on a known payment', () => {
    const database = openDatabase(':memory:');
    const donations = createDonationRepository(database);
    const publicId = create(donations);
    donations.applyPaymentUpdate(publicId, report('a', 'confirmed', '1'), 'confirmed');
    earlierVersionWrites(database, publicId, 'a', 'finished', '1', 5_000);
    expect(donations.applyPaymentUpdate(publicId, report('a', 'confirmed', '1'), 'confirmed')).toMatchObject({ outcome: 'stale' });
    expect(donations.applyPaymentUpdate(publicId, report('b', 'finished', '0.5'), 'confirmed')).toMatchObject({
      alertTriggered: false,
      donation: { creditedMinor: 7_500 },
    });
  });

  it('brings back a first payment that the earlier version overwrote, without doubling its credit', () => {
    const database = openDatabase(':memory:');
    const donations = createDonationRepository(database);
    const publicId = create(donations);
    donations.applyPaymentUpdate(publicId, report('a', 'finished', '1'), 'confirmed');
    // The version before credited amounts leaves the first payment's credit behind.
    earlierVersionWrites(database, publicId, 'b', 'finished', '0.1', 5_000);
    expect(donations.applyPaymentUpdate(publicId, report('c', 'expired', '0'), 'confirmed')).toMatchObject({
      donation: { status: 'finished', creditedMinor: 5_000 },
    });
    expect(donations.applyPaymentUpdate(publicId, report('b', 'finished', '0.1'), 'confirmed')).toMatchObject({
      donation: { creditedMinor: 5_500 },
    });
  });
});
