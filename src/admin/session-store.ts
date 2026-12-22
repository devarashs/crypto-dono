/**
 * Admin sign-ins kept in the database, so a restart or deploy does not sign
 * the streamer out. A session store for @fastify/session.
 *
 * The plugin gives each session two ids: a stable store id, which finds the row,
 * and a generation, which changes when the session is regenerated. The signed
 * cookie holds both. Only a SHA-256 of the store id is written here, so a copy
 * of the database (a backup, say) cannot be used to sign in.
 *
 * The plugin saves the session on every admin request with a fresh expiry
 * (rolling), which makes the expiry slide: it ends after a stretch without
 * visits, not a fixed time after signing in.
 */
import { createHash } from 'node:crypto';
import type { Session } from 'fastify';
import type { Database } from '../database.ts';

type Callback = (error?: unknown) => void;

/** Where the plugin keeps a session's generation. */
const metadataKey = '__fastifySessionMetadata';

const hashId = (storeId: string) => createHash('sha256').update(storeId).digest('hex');

/**
 * A session that was never regenerated has its store id as its generation. The
 * plugin reads missing metadata as exactly that, so it is left out rather than
 * writing the store id in the clear.
 */
function serialize(storeId: string, session: Session): string {
  return JSON.stringify(session, (key, value: unknown) =>
    key === metadataKey && (value as { generation?: unknown }).generation === storeId ? undefined : value,
  );
}

function expiryOf(session: Session): string {
  const expires = session.cookie.expires;
  if (expires == null) throw new Error('admin sessions must have an expiry');
  return new Date(expires).toISOString();
}

export type AdminSessionStore = ReturnType<typeof createSqliteSessionStore>;

export function createSqliteSessionStore(database: Database, now: () => Date = () => new Date()) {
  const upsertStatement = database.prepare(`
    INSERT INTO admin_sessions (id_hash, data, expires_at) VALUES (?, ?, ?)
    ON CONFLICT (id_hash) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at
  `);
  // One statement, so the check and the write cannot be separated.
  const compareAndSetStatement = database.prepare(`
    UPDATE admin_sessions SET data = ?, expires_at = ?
    WHERE id_hash = ? AND COALESCE(json_extract(data, '$.${metadataKey}.generation'), ?) = ?
  `);
  const getStatement = database.prepare('SELECT data, expires_at FROM admin_sessions WHERE id_hash = ?');
  const deleteStatement = database.prepare('DELETE FROM admin_sessions WHERE id_hash = ?');
  const deleteAllStatement = database.prepare('DELETE FROM admin_sessions');
  const pruneStatement = database.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?');

  return {
    set(storeId: string, session: Session, callback: Callback): void {
      try {
        const expiresAt = expiryOf(session);
        pruneStatement.run(now().toISOString());
        upsertStatement.run(hashId(storeId), serialize(storeId, session), expiresAt);
        callback();
      } catch (error) {
        callback(error);
      }
    },

    /**
     * Replaces a session only if it is still there and unchanged, so a request
     * already under way cannot bring back one that was signed out meanwhile.
     */
    compareAndSet(storeId: string, expectedGeneration: string, session: Session, callback: Callback): void {
      try {
        const { changes } = compareAndSetStatement.run(
          serialize(storeId, session),
          expiryOf(session),
          hashId(storeId),
          storeId,
          expectedGeneration,
        );
        // ENOENT is how the plugin is told the session is gone; it then clears the cookie.
        if (changes === 0) throw Object.assign(new Error('The session does not exist or has changed'), { code: 'ENOENT' });
        callback();
      } catch (error) {
        callback(error);
      }
    },

    get(storeId: string, callback: (error: unknown, session?: Session | null) => void): void {
      try {
        const row = getStatement.get(hashId(storeId)) as { data: string; expires_at: string } | undefined;
        if (row === undefined || row.expires_at <= now().toISOString()) {
          callback(null, null);
          return;
        }
        callback(null, JSON.parse(row.data) as Session);
      } catch (error) {
        callback(error);
      }
    },

    destroy(storeId: string, callback: Callback): void {
      try {
        deleteStatement.run(hashId(storeId));
        callback();
      } catch (error) {
        callback(error);
      }
    },

    /** Signs every browser out. */
    destroyAll(): void {
      deleteAllStatement.run();
    },
  };
}
