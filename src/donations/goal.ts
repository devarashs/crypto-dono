/**
 * The donation goal: an amount the streamer is collecting for, shown on stream.
 * There is one at a time. Its total is worked out from the donations on every
 * read, so a refund lowers it and a late payment raises it by itself.
 */
import { runInTransaction, type Database } from '../database.ts';
import { currencyFractionDigits, formatMinorUnits, parseAmountToMinorUnits } from '../money.ts';
import { normaliseText } from './donation-form.ts';
import { countedDonations } from './leaderboard.ts';

export type Goal = {
  readonly title: string;
  readonly targetMinor: number;
  /** Lower-case ISO 4217 code. Only donations in this currency count. */
  readonly currency: string;
  /** First day that counts, as YYYY-MM-DD in UTC. */
  readonly startsOn: string;
};

export type GoalProgress = Goal & {
  /** The credited amounts of the counted donations, added up. */
  readonly raisedMinor: number;
};

export type GoalStore = ReturnType<typeof createGoalStore>;

/**
 * Everyone's donations count, anonymous and unlisted ones too: the goal shows a
 * total, never a name. A donation belongs to the day its payment counted.
 * Reads the whole table, which is quick at one streamer's volume.
 */
const raisedSql = `
  SELECT COALESCE(SUM(credited_minor), 0) AS raised_minor FROM donations
  WHERE ${countedDonations} AND alert_triggered_at >= :startsOn
`;

export function createGoalStore(database: Database, now: () => Date = () => new Date()) {
  const findStatement = database.prepare('SELECT title, target_minor, currency, starts_on FROM donation_goal');
  const deleteStatement = database.prepare('DELETE FROM donation_goal');
  const insertStatement = database.prepare(
    'INSERT INTO donation_goal (id, title, target_minor, currency, starts_on, updated_at) VALUES (1, ?, ?, ?, ?, ?)',
  );
  const raisedStatement = database.prepare(raisedSql);
  const currenciesStatement = database.prepare('SELECT DISTINCT currency FROM donations ORDER BY currency');

  return {
    /** The goal and how far along it is, or `null` when none is set. */
    progress(): GoalProgress | null {
      const row = findStatement.get() as { title: string; target_minor: number; currency: string; starts_on: string } | undefined;
      if (row === undefined) return null;
      // A timestamp sorts after the bare date it starts with, so midnight counts.
      const { raised_minor } = raisedStatement.get({ currency: row.currency, startsOn: row.starts_on }) as { raised_minor: number };
      return {
        title: row.title,
        targetMinor: row.target_minor,
        currency: row.currency,
        startsOn: row.starts_on,
        raisedMinor: raised_minor,
      };
    },

    /** Sets the goal, replacing any other. */
    save(goal: Goal): void {
      runInTransaction(database, () => {
        deleteStatement.run();
        insertStatement.run(goal.title, goal.targetMinor, goal.currency, goal.startsOn, now().toISOString());
      });
    },

    /** Donations are not touched. */
    remove(): void {
      deleteStatement.run();
    },

    /** Currencies that donations were made in. */
    donationCurrencies(): string[] {
      return (currenciesStatement.all() as { currency: string }[]).map((row) => row.currency);
    },
  };
}

/** Raised as a whole percentage, rounded down so 100 always means reached. May exceed 100. */
export function goalPercent(goal: Pick<GoalProgress, 'raisedMinor' | 'targetMinor'>): number {
  return Number((BigInt(goal.raisedMinor) * 100n) / BigInt(goal.targetMinor));
}

export const goalTitleMaxLength = 60;

/** The raw values as typed, echoed back into the form when it is re-shown. */
export type GoalFormValues = {
  readonly title: string;
  readonly target: string;
  readonly currency: string;
  readonly startsOn: string;
};
export type GoalFormErrors = Partial<Record<keyof GoalFormValues, string>>;
export type GoalFormResult =
  | { readonly ok: true; readonly goal: Goal }
  | { readonly ok: false; readonly errors: GoalFormErrors; readonly values: GoalFormValues };

/** @param currencies The currencies offered; any other is refused. */
export function validateGoalForm(body: unknown, currencies: readonly string[]): GoalFormResult {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const read = (name: keyof GoalFormValues) => (typeof record[name] === 'string' ? record[name] : '');
  const values = { title: read('title'), target: read('target'), currency: read('currency'), startsOn: read('startsOn') };
  const errors: GoalFormErrors = {};

  const title = normaliseText(values.title);
  if (title === '') errors.title = 'Enter a title.';
  else if ([...title].length > goalTitleMaxLength) errors.title = `Keep the title to ${goalTitleMaxLength} characters or fewer.`;

  let targetMinor: number | undefined;
  if (!currencies.includes(values.currency)) {
    errors.currency = 'Choose one of the listed currencies.';
  } else {
    const fractionDigits = currencyFractionDigits(values.currency);
    targetMinor = parseAmountToMinorUnits(values.target, fractionDigits);
    if (targetMinor === undefined || targetMinor === 0) {
      errors.target = `Enter an amount above zero, like ${formatMinorUnits(500 * 10 ** fractionDigits, fractionDigits)}.`;
    }
  }

  if (!isCalendarDate(values.startsOn)) errors.startsOn = 'Enter a date, like 2026-01-31.';

  if (Object.keys(errors).length > 0 || targetMinor === undefined) return { ok: false, errors, values };
  return { ok: true, goal: { title, targetMinor, currency: values.currency, startsOn: values.startsOn } };
}

/** YYYY-MM-DD, and a day that exists: 2026-02-30 does not. */
function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}
