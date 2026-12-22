import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  latestSchemaVersion,
  migrations,
  openDatabase,
  readSchemaVersion,
  runInTransaction,
} from '../src/database.ts';
import { createDonationRepository } from '../src/donations/donation-repository.ts';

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

describe('upgrading an existing database', () => {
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
      parentPaymentId: null, received: { amountMinor: 200, currency: 'usd' },
    } as const;
    expect(createDonationRepository(database).applyPaymentUpdate('p1', update, 'confirmed')).toMatchObject({
      outcome: 'applied',
      alertTriggered: false,
      donation: { creditedMinor: 200 },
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
