/**
 * The donation history as a CSV file for a spreadsheet: one row per donation,
 * paid or not, oldest first.
 */
import { currencyFractionDigits, formatMinorUnits } from '../money.ts';
import type { Donation, DonationRepository } from './donation-repository.ts';
import { isUnpaidOutcome } from './payment-status.ts';

/** Rows read at a time, so a long history is never in memory as a whole. */
const rowsPerRead = 200;

const header = ['Date (UTC)', 'Donor', 'Message', 'Requested amount', 'Credited amount', 'Currency', 'Status', 'Payment IDs'];

/** Yields the file in pieces. Donations made while it runs are included. */
export function* donationCsv(donations: Pick<DonationRepository, 'listOldestFirst' | 'listPayments'>): Generator<string> {
  // The byte order mark tells Excel that the file is UTF-8.
  yield `\uFEFF${csvRow(header)}`;
  let afterId = 0;
  while (true) {
    const page = donations.listOldestFirst({ afterId, limit: rowsPerRead });
    const last = page.at(-1);
    if (last === undefined) return;
    yield page.map((donation) => csvRow(donationCells(donation, donations.listPayments(donation.id).map(({ paymentId }) => paymentId)))).join('');
    afterId = last.id;
  }
}

function donationCells(donation: Donation, paymentIds: readonly string[]): string[] {
  const amount = (minorUnits: number) => formatMinorUnits(minorUnits, currencyFractionDigits(donation.currency));
  // An earlier version of the service, run for a while after this one, records a
  // refund without lowering the credit. The boards leave such a donation out too.
  const credited = isUnpaidOutcome(donation.status) ? null : donation.creditedMinor;
  return [
    donation.createdAt.slice(0, 19).replace('T', ' '),
    donation.donorName,
    donation.message,
    amount(donation.amountMinor),
    credited === null ? '' : amount(credited),
    donation.currency.toUpperCase(),
    donation.status,
    paymentIds.join(' '),
  ];
}

function csvRow(cells: readonly string[]): string {
  return `${cells.map((cell) => `"${withoutFormulas(cell).replaceAll('"', '""')}"`).join(',')}\r\n`;
}

/**
 * Donors choose their name and message, and a spreadsheet runs a cell that starts
 * with one of these characters as a formula. An apostrophe in front makes it text.
 *
 * Also after a semicolon, tab or line break: where Excel separates columns with
 * those instead of commas, it ignores the quotes inside a line and starts a new
 * cell there. The wide forms count as the plain ones in some versions of Excel.
 */
function withoutFormulas(cell: string): string {
  return cell.replace(/(?<=^|[;\t\r\n])(?=[\s"]*[=+\-@＝＋－＠])/g, "'");
}
