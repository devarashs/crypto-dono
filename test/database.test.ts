import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEventLog } from '../src/events/event-log.ts';
import {
  applyMigrations,
  latestSchemaVersion,
  migrations,
  openDatabase,
  readSchemaVersion,
  runInTransaction,
} from '../src/database.ts';
import { createDonationRepository } from '../src/donations/donation-repository.ts';
import { donorNameKey } from '../src/donations/donor-name-key.ts';
import { createLeaderboardQueries } from '../src/donations/leaderboard.ts';
import { paidInFull } from './support/payments.ts';

describe('openDatabase', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'crypto-dono-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('creates missing parent directories and migrates to the latest version', () => {
    const database = openDatabase(join(directory, 'nested', 'deeper', 'db.sqlite'));
    expect(readSchemaVersion(database)).toBe(latestSchemaVersion);
    database.close();
  });

  it('keeps data across reopen and does not re-run migrations', () => {
    const path = join(directory, 'db.sqlite');
    const first = openDatabase(path);
    first
      .prepare(
        `INSERT INTO donations (public_id, donor_name, amount_minor, currency, created_at, updated_at)
         VALUES ('p1', 'Ann', 500, 'usd', 't', 't')`,
      )
      .run();
    first.close();

    const second = openDatabase(path);
    expect(readSchemaVersion(second)).toBe(latestSchemaVersion);
    expect(second.prepare('SELECT donor_name FROM donations').all()).toEqual([
      { donor_name: 'Ann' },
    ]);
    second.close();
  });

  it('uses WAL journaling so reads do not block on writes', () => {
    const database = openDatabase(join(directory, 'db.sqlite'));
    expect(database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    database.close();
  });
});

describe('applyMigrations', () => {
  it('rolls back a failing migration and keeps the previous version', () => {
    const database = openDatabase(':memory:');
    expect(() =>
      applyMigrations(database, [
        { version: latestSchemaVersion + 1, description: 'half applied', sql: 'CREATE TABLE t (x); SELECT nonsense FROM nowhere;' },
      ]),
    ).toThrow();
    expect(readSchemaVersion(database)).toBe(latestSchemaVersion);
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 't'").get()).toBeUndefined();
  });

  it('skips migrations at or below the current version', () => {
    const database = openDatabase(':memory:');
    applyMigrations(database, [{ version: 1, description: 'already applied', sql: 'NOT VALID SQL' }]);
    expect(readSchemaVersion(database)).toBe(latestSchemaVersion);
  });
});

describe('migrations that arrive out of order', () => {
  const create = (version: number) => ({ version, description: `t${version}`, sql: `CREATE TABLE t${version} (x)` });
  const tables = (database: DatabaseSync) =>
    (database.prepare("SELECT name FROM sqlite_master WHERE name GLOB 't[0-9]*' ORDER BY name").all() as { name: string }[]).map((row) => row.name);

  it('applies a lower number that is added after a higher one, once', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, [create(1), create(3)]);
    expect(readSchemaVersion(database)).toBe(3);
    const all = [create(1), create(2), create(3)];
    applyMigrations(database, all);
    applyMigrations(database, all);
    expect(tables(database)).toEqual(['t1', 't2', 't3']);
    // Never goes down: earlier versions of this code go by this number.
    expect(readSchemaVersion(database)).toBe(3);
  });

  it('continues after an earlier version ran a migration without listing it', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, [create(1)]);
    // An earlier version, which only keeps the number, then runs 2.
    database.exec('CREATE TABLE t2 (x); PRAGMA user_version = 2');
    applyMigrations(database, [create(1), create(2), create(3)]);
    expect(tables(database)).toEqual(['t1', 't2', 't3']);
  });

  it('still applies a lower number that was never run', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, [create(1), create(3)]);
    // Opened by an earlier version in between, which changes nothing.
    applyMigrations(database, [create(1)]);
    applyMigrations(database, [create(1), create(2), create(3)]);
    expect(tables(database)).toEqual(['t1', 't2', 't3']);
  });

  it('takes over a database from before migrations were listed, whatever it ran', () => {
    const database = new DatabaseSync(':memory:');
    // As an earlier version left it, having run 1 and 2.
    database.exec('CREATE TABLE t1 (x); CREATE TABLE t2 (x); PRAGMA user_version = 2');
    // This version knows 1 and 3; the next one knows them all.
    applyMigrations(database, [create(1), create(3)]);
    applyMigrations(database, [create(1), create(2), create(3)]);
    expect(tables(database)).toEqual(['t1', 't2', 't3']);
  });
});

describe('upgrading an existing database', () => {
  it('does not replay events from before alerts were kept', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, migrations.filter((migration) => migration.version <= 11));
    database
      .prepare("INSERT INTO stream_events (alert_id, platform, kind, actor_name, received_at) VALUES ('a', 'twitch', 'sub', 'Ann', ?)")
      .run(new Date().toISOString());
    applyMigrations(database, migrations);
    expect(createEventLog(database).listPendingAlerts('1970-01-01T00:00:00.000Z')).toEqual([]);
  });

  it('adds alert_triggered_at to a version 1 database without touching its rows', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, migrations.filter((migration) => migration.version === 1));
    database
      .prepare(
        `INSERT INTO donations (public_id, donor_name, amount_minor, currency, status, created_at, updated_at)
         VALUES ('p1', 'Ann', 500, 'usd', 'finished', 't', 't')`,
      )
      .run();

    applyMigrations(database, migrations);

    expect(readSchemaVersion(database)).toBe(latestSchemaVersion);
    expect(database.prepare('SELECT donor_name, status, alert_triggered_at FROM donations').all()).toEqual([
      { donor_name: 'Ann', status: 'finished', alert_triggered_at: null },
    ]);
  });
});

describe('upgrading to the leaderboard schema', () => {
  it('lists earlier donations and backfills a case-insensitive name key', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, migrations.filter((migration) => migration.version <= 3));
    const insert = database.prepare(
      `INSERT INTO donations (public_id, donor_name, amount_minor, currency, created_at, updated_at)
       VALUES (?, ?, 500, 'usd', 't', 't')`,
    );
    insert.run('p1', 'Ann');
    insert.run('p2', 'ＡＮＮ');
    insert.run('p3', 'Émile');

    applyMigrations(database, migrations);

    expect(
      database.prepare('SELECT donor_name_key, show_on_leaderboard FROM donations ORDER BY id').all(),
    ).toEqual([
      { donor_name_key: 'ann', show_on_leaderboard: 1 },
      { donor_name_key: 'ann', show_on_leaderboard: 1 },
      { donor_name_key: 'émile', show_on_leaderboard: 1 },
    ]);
  });

  it('rolls back the schema change if the backfill fails', () => {
    const database = openDatabase(':memory:');
    expect(() =>
      applyMigrations(database, [
        {
          version: latestSchemaVersion + 1,
          description: 'failing backfill',
          sql: 'CREATE TABLE t (x)',
          backfill: () => {
            throw new Error('backfill broke');
          },
        },
      ]),
    ).toThrow('backfill broke');
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 't'").get()).toBeUndefined();
  });
});

describe('upgrading to credited amounts', () => {
  it('keeps the amount of finished donations and leaves every other one unknown', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, migrations.filter((migration) => migration.version <= 11));
    const insert = database.prepare(
      `INSERT INTO donations (public_id, donor_name, amount_minor, currency, status, created_at, updated_at)
       VALUES (?, 'Ann', 500, 'usd', ?, 't', 't')`,
    );
    const statuses = ['finished', 'partially_paid', 'confirmed', 'sending', 'refunded', 'expired'];
    for (const status of statuses) insert.run(status, status);

    applyMigrations(database, migrations);

    expect(database.prepare('SELECT status, amount_minor, credited_minor FROM donations ORDER BY id').all()).toEqual(
      statuses.map((status) => ({ status, amount_minor: 500, credited_minor: status === 'finished' ? 500 : null })),
    );
  });

  it('fills in an earlier donation when its IPN is sent again, without a second alert', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, migrations.filter((migration) => migration.version <= 11));
    database.exec(
      `INSERT INTO donations (public_id, donor_name, amount_minor, currency, status, nowpayments_payment_id, alert_triggered_at, created_at, updated_at)
       VALUES ('p1', 'Ann', 500, 'usd', 'partially_paid', '1', 't', 't', 't')`,
    );
    applyMigrations(database, migrations);
    const update = {
      status: 'partially_paid', paymentId: '1', invoiceId: null, payCurrency: 'ltc', actuallyPaid: '1',
      received: { numerator: 200n, denominator: 1n, currency: 'usd' },
    } as const;
    expect(createDonationRepository(database).applyPaymentUpdate('p1', update, 'confirmed')).toMatchObject({
      outcome: 'applied',
      alertTriggered: false,
      donation: { creditedMinor: 200 },
    });
  });
});

describe('deploy/preview-credited-amounts.sql', () => {
  const previewSql = readFileSync(new URL('../deploy/preview-credited-amounts.sql', import.meta.url), 'utf8');
  const version11 = migrations.filter((migration) => migration.version <= 11);

  it('counts exactly the donations that leave the boards', () => {
    const directory = mkdtempSync(join(tmpdir(), 'crypto-dono-'));
    const path = join(directory, 'db.sqlite');
    const database = new DatabaseSync(path);
    try {
      database.exec('PRAGMA journal_mode = WAL');
      applyMigrations(database, version11);
      const insert = database.prepare(
        `INSERT INTO donations (public_id, donor_name, donor_name_key, amount_minor, currency, status, show_on_leaderboard, alert_triggered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 't', 't')`,
      );
      let count = 0;
      const add = (status: string, amount: number, options: { name?: string; currency?: string; listed?: number; alerted?: string | null } = {}) => {
        const { name = 'Ann', currency = 'usd', listed = 1, alerted = 't' } = options;
        insert.run(`p${(count += 1)}`, name, donorNameKey(name), amount, currency, status, listed, alerted);
      };
      for (const status of ['finished', 'refunded', 'failed']) add(status, 1);
      add('partially_paid', 10_000);
      add('partially_paid', 500);
      add('confirmed', 700);
      add('expired', 90);
      add('confirmed', 300, { currency: 'eur' });
      add('confirmed', 1, { name: 'Anonymous' });
      add('confirmed', 1, { listed: 0 });
      add('confirming', 1, { alerted: null });

      // Read-only beside an open writer, as the file's instructions do.
      const reader = new DatabaseSync(path, { readOnly: true });
      const preview = reader.prepare(previewSql).all().map((row) => ({ ...row }));
      reader.close();
      expect(preview).toEqual([
        { currency: 'eur', status: 'all', donations: 1, total_minor: 300 },
        { currency: 'eur', status: 'confirmed', donations: 1, total_minor: 300 },
        { currency: 'usd', status: 'all', donations: 4, total_minor: 11_290 },
        { currency: 'usd', status: 'confirmed', donations: 1, total_minor: 700 },
        { currency: 'usd', status: 'expired', donations: 1, total_minor: 90 },
        { currency: 'usd', status: 'partially_paid', donations: 2, total_minor: 10_500 },
      ]);

      // Listed before the update: the finished one and the four previewed.
      applyMigrations(database, migrations);
      expect(createLeaderboardQueries(database).biggest('usd', 100)).toEqual([{ donorName: 'Ann', amountMinor: 1 }]);
      expect(createLeaderboardQueries(database).biggest('eur', 100)).toEqual([]);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns no rows when nothing leaves', () => {
    const database = new DatabaseSync(':memory:');
    applyMigrations(database, version11);
    expect(database.prepare(previewSql).all()).toEqual([]);
  });
});

describe('after a rollback and a second update', () => {
  it('a donation finished in between is filled in by resending its IPN', () => {
    const database = openDatabase(':memory:');
    const repository = createDonationRepository(database);
    const { publicId } = repository.create({ donorName: 'Ann', message: '', amountMinor: 500, currency: 'usd' });
    // What the previous version writes: it does not know credited_minor.
    database
      .prepare("UPDATE donations SET status = 'finished', nowpayments_payment_id = '1', pay_currency = 'ltc', alert_triggered_at = 't' WHERE public_id = ?")
      .run(publicId);
    applyMigrations(database, migrations);
    expect(repository.findByPublicId(publicId)?.creditedMinor).toBeNull();

    const resent = { status: 'finished', paymentId: '1', invoiceId: null, payCurrency: 'ltc', actuallyPaid: '1', ...paidInFull() } as const;
    expect(repository.applyPaymentUpdate(publicId, resent, 'confirmed')).toMatchObject({
      outcome: 'applied',
      alertTriggered: false,
      donation: { creditedMinor: 500 },
    });
  });
});

describe('runInTransaction', () => {
  it('commits when the work returns', () => {
    const database = openDatabase(':memory:');
    database.exec('CREATE TABLE t (x INTEGER)');
    const value = runInTransaction(database, () => {
      database.exec('INSERT INTO t VALUES (1)');
      return 'done';
    });
    expect(value).toBe('done');
    expect(database.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 1 });
  });

  it('rolls back and rethrows when the work throws', () => {
    const database = openDatabase(':memory:');
    database.exec('CREATE TABLE t (x INTEGER)');
    expect(() =>
      runInTransaction(database, () => {
        database.exec('INSERT INTO t VALUES (1)');
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(database.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 0 });
  });
});
