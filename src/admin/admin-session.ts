/**
 * What makes an admin session valid. @fastify/session ends one after a stretch
 * without visits; the rules here come on top: it belongs to the ADMIN_PASSWORD
 * it was opened with, and it does not outlive a fixed time however often it is
 * used.
 */
import { createHmac } from 'node:crypto';

/** Kept in the session from sign-in on. */
export type AdminSignIn = {
  /** Which password it was opened with; see `createAdminSessionPolicy`. */
  readonly credentials: string;
  /** Milliseconds since the epoch. */
  readonly signedInAt: number;
};

/** Signed out this long after signing in, visits or not. */
export const maxSessionAgeMs = 90 * 24 * 60 * 60 * 1000;

/**
 * @param password The current ADMIN_PASSWORD.
 * @param secret The session signing key. Keys the password's fingerprint, which
 *   is stored with each session, so the database alone does not allow guesses
 *   at the password to be checked.
 */
export function createAdminSessionPolicy(password: string, secret: string, now: () => number) {
  const credentials = createHmac('sha256', secret).update('admin-credentials\0').update(password, 'utf8').digest('hex');
  return {
    signIn: (): AdminSignIn => ({ credentials, signedInAt: now() }),
    isValid: (signIn: AdminSignIn | undefined): boolean =>
      signIn !== undefined && signIn.credentials === credentials && now() - signIn.signedInAt < maxSessionAgeMs,
  };
}
