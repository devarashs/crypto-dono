import { describe, expect, it } from 'vitest';
import { donationCsv } from '../src/donations/donation-csv.ts';
import { createInMemoryStore } from './support/in-memory-store.ts';
import { paidInFull } from './support/payments.ts';

const headerLine = '"Date (UTC)","Donor","Message","Requested amount","Credited amount","Currency","Status","Payment IDs"';

function setUp() {
  const store = createInMemoryStore(() => new Date('2026-10-02T12:34:56.789Z'));
  const { donations } = store;
  return {
    ...store,
    create: (fields: Partial<Parameters<typeof donations.create>[0]> = {}) =>
      donations.create({ donorName: 'Ann', message: '', amountMinor: 500, currency: 'usd', ...fields }).publicId,
    pay: (id: string, paymentId: string, extra: object = {}) =>
      donations.applyPaymentUpdate(
        id,
        { status: 'finished', paymentId, invoiceId: null, payCurrency: 'ltc', actuallyPaid: '1', ...paidInFull(), ...extra },
        'confirmed',
      ),
    /** The file's lines, without the byte order mark and the header. */
    rows() {
      const file = [...donationCsv(donations)].join('');
      expect(file.startsWith(`\uFEFF${headerLine}\r\n`)).toBe(true);
      expect(file.endsWith('\r\n')).toBe(true);
      return file.split('\r\n').slice(1, -1);
    },
  };
}

describe('donationCsv', () => {
  it('has only a header without donations', () => {
    expect(setUp().rows()).toEqual([]);
  });

  it('gives each donation one row, oldest first, with what was asked for and what was credited', () => {
    const { create, pay, rows } = setUp();
    create({ donorName: 'Never paid' });
    const twice = create({ message: 'He said "hi", twice', amountMinor: 1000 });
    pay(twice, '101', { status: 'partially_paid', priceAmount: '4' });
    pay(twice, '102', { status: 'partially_paid', priceAmount: '3.50' });
    pay(create({ currency: 'jpy' }), '103', paidInFull('jpy'));
    expect(rows()).toEqual([
      '"2026-10-02 12:34:56","Never paid","","5.00","","USD","created",""',
      '"2026-10-02 12:34:56","Ann","He said ""hi"", twice","10.00","7.50","USD","partially_paid","101 102"',
      '"2026-10-02 12:34:56","Ann","","500","500","JPY","finished","103"',
    ]);
  });

  it('credits nothing for a refund, even one an earlier version recorded', () => {
    const { create, pay, rows, database } = setUp();
    pay(create(), '1');
    pay(create(), '2');
    pay(create(), '2b');
    expect(rows()[0]).toContain('"5.00","5.00","USD","finished"');
    const [first] = database.prepare('SELECT public_id FROM donations ORDER BY id').all() as { public_id: string }[];
    pay(first!.public_id, '1', { status: 'refunded' });
    // What earlier versions do: the status alone.
    database.exec(`UPDATE donations SET status = 'refunded' WHERE nowpayments_payment_id = '2'`);
    expect(rows()[0]).toContain('"5.00","","USD","refunded"');
    expect(rows()[1]).toContain('"5.00","","USD","refunded"');
    expect(rows()[2]).toContain('"5.00","5.00","USD","finished"');
  });

  it.each([
    ['=1+1', "'=1+1"],
    ['+1', "'+1"],
    ['-1', "'-1"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['＝1+1', "'＝1+1"],
    ['\t=1', "'\t'=1"],
    [' =1', "' =1"],
    ['"=1', `'""=1`],
    // Excel may split at a semicolon, whatever the quotes say.
    ['a;=1', "a;'=1"],
    ['a;"=1', `a;'""=1`],
    ['a\n=1', "a\n'=1"],
    ['1+1=2, a-b', '1+1=2, a-b'],
    ['me@example.com', 'me@example.com'],
  ])('writes %j as text, not a formula', (text, expected) => {
    const { create, rows } = setUp();
    create({ donorName: text, message: text });
    expect(rows().join('\r\n')).toContain(`,"${expected}","${expected}",`);
  });

  it('reads a long history in steps, each donation once', () => {
    const { create, donations } = setUp();
    for (let index = 0; index < 450; index += 1) create({ donorName: `d${index}` });
    const pieces = [...donationCsv(donations)];
    expect(pieces).toHaveLength(4); // The header, then 200 + 200 + 50.
    const names = pieces.join('').match(/"d\d+"/g);
    expect(names).toEqual(Array.from({ length: 450 }, (_, index) => `"d${index}"`));
  });
});
