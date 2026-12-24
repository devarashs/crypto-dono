/**
 * Read-only queries for the public leaderboard.
 *
 * A donation counts for its credited amount, i.e. what was received. It is listed
 * when it is paid (its alert was triggered), was not later refunded, failed or
 * expired, is in the configured currency, and the donor did not opt
 * out. Names are grouped by their case-insensitive key. "Anonymous" never
 * appears in any list: it is not one person, and the streamer chose
 * (2026-10-12) that every public list shows named donors only. Anonymous
 * donations still alert on stream.
 *
 * Names are unverified: two people using one name share a row, and anyone can
 * donate under an existing name. Accepted when the feature was agreed.
 */
import type { Database } from '../database.ts';
import { anonymousDonorName } from './donation-form.ts';
import { donorNameKey } from './donor-name-key.ts';

export type TopDonor = {
  /** The spelling from the donor's most recent donation. */
  readonly donorName: string;
  readonly totalMinor: number;
  readonly donationCount: number;
  /** ISO timestamp of the most recent counted donation. */
  readonly lastDonatedAt: string;
};

export type RecentDonation = {
  readonly donorName: string;
  readonly amountMinor: number;
  /** ISO timestamp of when the payment counted. */
  readonly donatedAt: string;
};

/** One donation as shown in the on-stream table of biggest donations. */
export type BigDonation = {
  readonly donorName: string;
  readonly amountMinor: number;
};

export type LeaderboardQueries = ReturnType<typeof createLeaderboardQueries>;

/** The donations that count towards any total: paid, and not undone since. */
export const countedDonations = `
  alert_triggered_at IS NOT NULL
  AND credited_minor > 0
  AND status NOT IN ('refunded', 'failed', 'expired')
  AND currency = :currency
`;

/** The rows a public list may show; the same rule in every query. */
const listedPaidDonations = `
  show_on_leaderboard = 1
  AND ${countedDonations}
  AND donor_name_key <> :anonymousKey
`;

/**
 * Bounded by LIMIT, and the partial index on donor_name_key covers the filter.
 * Ties go to whoever reached the total first, so ranks are stable. Exported so
 * a test can check the real query plan.
 */
export const topDonorsSql = `
    SELECT
      donor_name_key,
      SUM(credited_minor) AS total_minor,
      COUNT(*) AS donation_count,
      MAX(alert_triggered_at) AS last_donated_at,
      (
        SELECT latest.donor_name FROM donations AS latest
        WHERE latest.donor_name_key = grouped.donor_name_key AND ${listedPaidDonations}
        ORDER BY latest.id DESC LIMIT 1
      ) AS donor_name
    FROM donations AS grouped
    WHERE ${listedPaidDonations}
    GROUP BY donor_name_key
    ORDER BY total_minor DESC, last_donated_at ASC
    LIMIT :limit
`;

/** Newest first through the donations_recent index. Exported for the plan test. */
export const recentSql = `
    SELECT donor_name, credited_minor AS amount_minor, alert_triggered_at
    FROM donations
    WHERE ${listedPaidDonations}
    ORDER BY alert_triggered_at DESC
    LIMIT :limit
`;

/**
 * Largest single donations through the donations_biggest index. Ties go to the
 * earlier donation, so a newcomer has to beat an amount, not just match it.
 * Exported for the plan test.
 */
export const biggestSql = `
    SELECT donor_name, credited_minor AS amount_minor
    FROM donations
    WHERE ${listedPaidDonations}
    ORDER BY credited_minor DESC, alert_triggered_at ASC
    LIMIT :limit
`;

export function createLeaderboardQueries(database: Database) {
  const topDonorsStatement = database.prepare(topDonorsSql);
  const recentStatement = database.prepare(recentSql);
  const biggestStatement = database.prepare(biggestSql);
  const anonymousKey = donorNameKey(anonymousDonorName);

  return {
    /** Highest totals per donor name, at most `limit` rows. */
    topDonors(currency: string, limit: number): TopDonor[] {
      const rows = topDonorsStatement.all({ currency, anonymousKey, limit: clampLimit(limit) }) as {
        donor_name: string;
        total_minor: number;
        donation_count: number;
        last_donated_at: string;
      }[];
      return rows.map((row) => ({
        donorName: row.donor_name,
        totalMinor: row.total_minor,
        donationCount: row.donation_count,
        lastDonatedAt: row.last_donated_at,
      }));
    },

    /** Largest single counted donations, at most `limit` rows. */
    biggest(currency: string, limit: number): BigDonation[] {
      const rows = biggestStatement.all({ currency, anonymousKey, limit: clampLimit(limit) }) as {
        donor_name: string;
        amount_minor: number;
      }[];
      return rows.map((row) => ({ donorName: row.donor_name, amountMinor: row.amount_minor }));
    },

    /** Latest counted donations, newest first, at most `limit` rows. */
    recent(currency: string, limit: number): RecentDonation[] {
      const rows = recentStatement.all({ currency, anonymousKey, limit: clampLimit(limit) }) as {
        donor_name: string;
        amount_minor: number;
        alert_triggered_at: string;
      }[];
      return rows.map((row) => ({
        donorName: row.donor_name,
        amountMinor: row.amount_minor,
        donatedAt: row.alert_triggered_at,
      }));
    },
  };
}

/** Public endpoints must never run an unbounded query. */
function clampLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit), 1), 100);
}
