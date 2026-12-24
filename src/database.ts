/**
 * SQLite connection and schema migrations, using Node's built-in `node:sqlite`.
 *
 * Built-in rather than better-sqlite3 so the Docker image needs no native
 * compilation step and self-hosters have nothing extra to install.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { donorNameKey } from './donations/donor-name-key.ts';

export type Database = DatabaseSync;

type Migration = {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
  /** Data changes SQL cannot express, run after `sql` in the same transaction. */
  readonly backfill?: (database: Database) => void;
};

/**
 * Applied in order, each exactly once. The `schema_migrations` table records which
 * have run, so one that is merged after a higher number still runs; the numbers
 * need not be consecutive. The highest is also kept in SQLite's `user_version`
 * pragma, which is all that versions before that table read.
 *
 * Append only. Never edit or reorder an existing entry: deployed databases have
 * already run it, so a change would silently not apply to them.
 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    description: 'Create donations table',
    sql: `
      CREATE TABLE donations (
        id INTEGER PRIMARY KEY,
        -- Random identifier sent to NOWPayments as order_id and shown in URLs, so
        -- the sequential primary key never leaks donation volume.
        public_id TEXT NOT NULL UNIQUE,
        donor_name TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        -- Integer minor units (cents for USD) so no amount ever passes through a
        -- binary float.
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        -- Lower-case ISO 4217 code, as NOWPayments expects it.
        currency TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'created' CHECK (status IN (
          'created', 'waiting', 'confirming', 'confirmed', 'sending',
          'partially_paid', 'finished', 'failed', 'refunded', 'expired'
        )),
        nowpayments_invoice_id TEXT,
        nowpayments_payment_id TEXT,
        pay_currency TEXT,
        -- Crypto amounts kept as the decimal strings NOWPayments sends; they exceed
        -- float precision and are displayed, never computed with.
        actually_paid TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX donations_created_at ON donations (created_at);
    `,
  },
  {
    version: 2,
    description: 'Record when a donation triggered its alert',
    sql: `
      -- Set exactly once, in the same transaction as the status update that
      -- crossed the alert threshold. NULL means no alert has been triggered, which
      -- is what makes duplicate and retried IPNs harmless.
      ALTER TABLE donations ADD COLUMN alert_triggered_at TEXT;
    `,
  },
  {
    version: 3,
    description: 'Record when an overlay finished showing an alert',
    sql: `
      -- Triggered but not yet shown means an overlay missed it (OBS closed, a
      -- reconnect), so it is replayed when an overlay next connects.
      ALTER TABLE donations ADD COLUMN alert_shown_at TEXT;
      CREATE INDEX donations_pending_alerts ON donations (alert_triggered_at)
        WHERE alert_triggered_at IS NOT NULL AND alert_shown_at IS NULL;
    `,
  },
  {
    version: 4,
    description: 'Public leaderboard: opt-out flag and grouping key',
    sql: `
      -- 1 unless the donor unticked "show me on the public leaderboard".
      -- Donations from before the leaderboard existed default to listed, as agreed.
      ALTER TABLE donations ADD COLUMN show_on_leaderboard INTEGER NOT NULL DEFAULT 1
        CHECK (show_on_leaderboard IN (0, 1));
      -- Case- and Unicode-insensitive name, filled in by the app (see donor-name-key.ts).
      ALTER TABLE donations ADD COLUMN donor_name_key TEXT NOT NULL DEFAULT '';
      CREATE INDEX donations_leaderboard ON donations (donor_name_key)
        WHERE show_on_leaderboard = 1 AND alert_triggered_at IS NOT NULL;
      -- "Recent" reads newest-first; without this it sorts every donation per view.
      CREATE INDEX donations_recent ON donations (alert_triggered_at)
        WHERE show_on_leaderboard = 1 AND alert_triggered_at IS NOT NULL;
    `,
    backfill: (database) => {
      const rows = database.prepare('SELECT id, donor_name FROM donations').all() as {
        id: number;
        donor_name: string;
      }[];
      const update = database.prepare('UPDATE donations SET donor_name_key = ? WHERE id = ?');
      for (const row of rows) update.run(donorNameKey(row.donor_name), row.id);
    },
  },
  {
    version: 5,
    description: 'Index the biggest single donations for the on-stream table',
    sql: `
      -- Matches the query's ORDER BY exactly, so the top 10 are read straight
      -- off the index instead of sorting every listed donation.
      CREATE INDEX donations_biggest ON donations (amount_minor DESC, alert_triggered_at)
        WHERE show_on_leaderboard = 1 AND alert_triggered_at IS NOT NULL;
    `,
  },
  {
    version: 6,
    description: 'Platform connections and Twitch message de-duplication',
    sql: `
      -- One row per connected platform account (the streamer's own channel).
      CREATE TABLE platform_connections (
        platform TEXT PRIMARY KEY CHECK (platform IN ('twitch', 'kick', 'youtube')),
        account_id TEXT NOT NULL,
        account_login TEXT NOT NULL,
        -- 'active', or 'revoked' when the platform withdrew access.
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        status_reason TEXT,
        connected_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- Twitch delivers "at least once"; a message id seen before is ignored.
      -- Pruned after a day: Twitch retries within minutes, not days.
      CREATE TABLE twitch_messages (
        message_id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX twitch_messages_received_at ON twitch_messages (received_at);
    `,
  },
  {
    version: 7,
    description: 'Soundboard purchases',
    sql: `
      -- The sound a viewer paid to play, as listed at the time of purchase, so
      -- renaming or removing a sound later does not rewrite history. Both NULL
      -- for an ordinary donation. The price paid is amount_minor, as always.
      ALTER TABLE donations ADD COLUMN sound_id TEXT;
      ALTER TABLE donations ADD COLUMN sound_name TEXT;
    `,
  },
  {
    version: 8,
    description: 'One webhook de-duplication table for every platform',
    sql: `
      -- Webhooks are delivered "at least once"; a message id seen before is
      -- ignored. Kick ids are ULIDs and Twitch ids UUIDs, but the platform is in
      -- the key so an id can never collide across them. Pruned after a day.
      CREATE TABLE platform_messages (
        platform TEXT NOT NULL CHECK (platform IN ('twitch', 'kick', 'youtube')),
        message_id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY (platform, message_id)
      ) STRICT;
      CREATE INDEX platform_messages_received_at ON platform_messages (received_at);
      INSERT INTO platform_messages (platform, message_id, received_at)
        SELECT 'twitch', message_id, received_at FROM twitch_messages;
      DROP TABLE twitch_messages;
    `,
  },
  {
    version: 9,
    description: 'Platform events, for the live dashboard feed',
    sql: `
      -- Follows, subs, bits, Kicks and raids as they arrived, so the dashboard's
      -- activity feed survives a reload or restart. Kept 30 days. The viewer's
      -- name is public on the platform already; messages are what they sent
      -- with the event (a resub or bits message), never ordinary chat.
      CREATE TABLE stream_events (
        id INTEGER PRIMARY KEY,
        alert_id TEXT NOT NULL UNIQUE,
        platform TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        months INTEGER,
        count INTEGER,
        bits INTEGER,
        kicks INTEGER,
        viewers INTEGER,
        message TEXT,
        received_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX stream_events_received_at ON stream_events (received_at);
    `,
  },
  {
    version: 10,
    description: 'Admin sign-ins that survive restarts',
    sql: `
      -- One row per signed-in admin browser. The id is a SHA-256 of the session
      -- id in the cookie, so a copy of the database cannot be used to sign in.
      CREATE TABLE admin_sessions (
        id_hash TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX admin_sessions_expires_at ON admin_sessions (expires_at);
    `,
  },
  {
    version: 11,
    description: 'The latest chat messages, for the dashboard after a restart',
    sql: `
      -- Only the newest few hundred are kept (the dashboard's buffer); older rows
      -- are deleted as new ones arrive, and a moderator's removal deletes too.
      CREATE TABLE chat_messages (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        platform TEXT NOT NULL,
        user_id TEXT NOT NULL,
        message TEXT NOT NULL
      ) STRICT;
      CREATE INDEX chat_messages_user ON chat_messages (platform, user_id);
    `,
  },
  {
    version: 12,
    description: 'Record the amount each donation is credited for',
    sql: `
      -- What was received, in minor units; amount_minor is what was asked for.
      -- NULL means not known, which never counts for anything.
      ALTER TABLE donations ADD COLUMN credited_minor INTEGER CHECK (credited_minor >= 0);
      -- Earlier rows did not record enough to work the amount out. 'finished' is
      -- NOWPayments' word for paid, so those keep their amount. The rest stay
      -- unknown: their next IPN, or one resent from the dashboard, fills it in.
      UPDATE donations SET credited_minor = amount_minor WHERE status = 'finished';
      DROP INDEX donations_biggest;
      CREATE INDEX donations_biggest ON donations (credited_minor DESC, alert_triggered_at)
        WHERE show_on_leaderboard = 1 AND alert_triggered_at IS NOT NULL;
    `,
  },
  {
    version: 13,
    description: 'Keep platform event alerts until an overlay has shown them',
    sql: `
      -- 1 from an event's arrival until an overlay reports its alert as shown.
      -- 0 for kinds whose alert is off, and for every event from before this.
      ALTER TABLE stream_events ADD COLUMN alert_pending INTEGER NOT NULL DEFAULT 0
        CHECK (alert_pending IN (0, 1));
      CREATE INDEX stream_events_pending_alerts ON stream_events (received_at)
        WHERE alert_pending = 1;
    `,
  },
  {
    version: 14,
    description: 'Record each payment towards a donation in its own row',
    sql: `
      -- The payment columns on donations stay, as the summary of these rows that
      -- lists and boards read (and that earlier versions of the service need).
      CREATE TABLE payments (
        payment_id TEXT PRIMARY KEY,
        donation_id INTEGER NOT NULL REFERENCES donations (id),
        -- Set on a repeat or wrong-asset deposit: the payment it was sent to.
        parent_payment_id TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'waiting', 'confirming', 'confirmed', 'sending',
          'partially_paid', 'finished', 'failed', 'refunded', 'expired'
        )),
        pay_currency TEXT,
        -- As NOWPayments sent them: the price, what was due and what arrived.
        price_amount TEXT,
        price_currency TEXT,
        pay_amount TEXT,
        actually_paid TEXT,
        -- For payments from before this table: what the donation was credited,
        -- used until NOWPayments reports the amounts above.
        carried_minor INTEGER CHECK (carried_minor >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX payments_donation ON payments (donation_id);
      -- Only the latest payment of each donation is known. No amount changes:
      -- the donation keeps its credit and the payment carries the same.
      INSERT INTO payments (payment_id, donation_id, status, pay_currency, actually_paid, carried_minor, created_at, updated_at)
        SELECT nowpayments_payment_id, id, status, pay_currency, actually_paid, credited_minor, created_at, updated_at
        FROM donations
        WHERE nowpayments_payment_id IS NOT NULL AND status <> 'created'
        ORDER BY id DESC
        ON CONFLICT DO NOTHING;
    `,
  },
  {
    version: 15,
    description: 'Record when NOWPayments was last asked about a payment, and what that found',
    sql: `
      -- NULL until the first time; callbacks move updated_at instead.
      ALTER TABLE payments ADD COLUMN checked_at TEXT;
      CREATE INDEX payments_created_at ON payments (created_at);
      -- Set when asking, not a callback, is what made the donation count:
      -- 'credited' if it was by then too old to alert on stream.
      ALTER TABLE donations ADD COLUMN recovery TEXT CHECK (recovery IN ('alerted', 'credited'));
    `,
  },
  {
    version: 16,
    description: 'The donation goal shown on stream',
    sql: `
      -- At most one row. How much was raised is not stored: it is added up from
      -- the donations, so it is right after a refund too.
      CREATE TABLE donation_goal (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        title TEXT NOT NULL,
        target_minor INTEGER NOT NULL CHECK (target_minor > 0),
        currency TEXT NOT NULL,
        -- The first day that counts, YYYY-MM-DD in UTC.
        starts_on TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
];

/** The schema version a freshly opened database ends up at. */
export const latestSchemaVersion = Math.max(...migrations.map((migration) => migration.version));

/**
 * Opens (creating if needed) the database file and brings its schema up to date.
 *
 * @param path File path, or `:memory:` for tests. Parent directories are created.
 * @returns An open connection; the caller owns closing it.
 * @throws If the file cannot be opened or a migration fails. A failed migration is
 *   rolled back, leaving the database at the last good version.
 */
export function openDatabase(path: string): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  // WAL lets the overlay's reads proceed while a webhook writes. busy_timeout
  // waits out a briefly held lock instead of failing the request immediately.
  database.exec('PRAGMA journal_mode = WAL');
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec('PRAGMA foreign_keys = ON');
  applyMigrations(database, migrations);
  return database;
}

/** Exposed for tests; production code calls `openDatabase`. */
export function applyMigrations(database: Database, pending: readonly Migration[]): void {
  const applied = readAppliedMigrations(database);
  for (const migration of pending) {
    if (applied.has(migration.version)) continue;
    runInTransaction(database, () => {
      database.exec(migration.sql);
      migration.backfill?.(database);
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(migration.version);
      // PRAGMA cannot take a bound parameter; the version is an integer literal
      // from the list above, never input.
      const highest = Math.max(readSchemaVersion(database), Math.trunc(migration.version));
      database.exec(`PRAGMA user_version = ${highest}`);
    });
  }
}

/**
 * Which migrations have run.
 *
 * Versions of this code from before the table run every migration up to
 * `user_version` without listing them. That covers a database from before the
 * table, and one that such a version opened after the table was made. So whatever
 * `user_version` says beyond the highest one listed has run too, including any this
 * version of the code does not know. A gap below the highest has not.
 */
function readAppliedMigrations(database: Database): Set<number> {
  runInTransaction(database, () => {
    database.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY) STRICT');
    const { highest } = database.prepare('SELECT COALESCE(MAX(version), 0) AS highest FROM schema_migrations').get() as {
      highest: number;
    };
    const insert = database.prepare('INSERT INTO schema_migrations (version) VALUES (?)');
    for (let version = highest + 1; version <= readSchemaVersion(database); version += 1) insert.run(version);
  });
  const rows = database.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
  return new Set(rows.map((row) => row.version));
}

export function readSchemaVersion(database: Database): number {
  const row = database.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

/**
 * Runs `work` inside a transaction, committing on return and rolling back on throw.
 * node:sqlite has no transaction helper of its own.
 */
export function runInTransaction<T>(database: Database, work: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const value = work();
    database.exec('COMMIT');
    return value;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
