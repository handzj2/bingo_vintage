/** Run: npx jest test/journal-validation.spec.ts   (no database needed; imports the production code) */
import { BadRequestException } from '@nestjs/common';
import { fromMinor, sumMinor, toMinor } from '../src/modules/finance-core/money.util';
import { validateJournalLines } from '../src/modules/finance-core/journal-validation';

describe('toMinor / fromMinor (exact money)', () => {
  it('converts without floating point drift', () => {
    expect(toMinor(0.1) + toMinor(0.2)).toBe(toMinor(0.3));
    expect(toMinor('1234567.89')).toBe(123456789n);
    expect(fromMinor(123456789n)).toBe('1234567.89');
    expect(fromMinor(5n)).toBe('0.05');
    expect(fromMinor(-250n)).toBe('-2.50');
  });
  it('rejects more than two decimals instead of rounding', () => {
    expect(() => toMinor(10.005)).toThrow(BadRequestException);
    expect(() => toMinor('10.005')).toThrow(BadRequestException);
    expect(() => toMinor(NaN)).toThrow(BadRequestException);
  });
  it('rejects values larger than NUMERIC(15,2)', () => {
    expect(() => toMinor('10000000000000.00')).toThrow(BadRequestException);
  });
  it('treats empty as zero and sums exactly', () => {
    expect(toMinor(undefined)).toBe(0n);
    expect(sumMinor([toMinor(0.1), toMinor(0.2), toMinor(0.3)])).toBe(60n);
  });
});

describe('validateJournalLines', () => {
  const ok = [
    { accountId: 1, debit: 100000 },
    { accountId: 2, credit: 100000 },
  ];

  it('accepts a balanced two-line journal and reports the total', () => {
    const v = validateJournalLines(ok);
    expect(v.total).toBe('100000.00');
    expect(v.lines.length).toBe(2);
    expect(v.lines[0].lineNo).toBe(1);
  });
  it('accepts a split journal that balances only when summed', () => {
    expect(() => validateJournalLines([
      { accountId: 1, debit: 0.1 }, { accountId: 1, debit: 0.2 }, { accountId: 2, credit: 0.3 },
    ])).not.toThrow();
  });
  it('rejects an unbalanced journal', () => {
    expect(() => validateJournalLines([{ accountId: 1, debit: 100 }, { accountId: 2, credit: 99.99 }])).toThrow(/not balanced/);
  });
  it('rejects fewer than two lines', () => {
    expect(() => validateJournalLines([{ accountId: 1, debit: 100 }])).toThrow(BadRequestException);
    expect(() => validateJournalLines([])).toThrow(BadRequestException);
  });
  it('rejects a line with both sides, neither side, or a negative amount', () => {
    expect(() => validateJournalLines([{ accountId: 1, debit: 5, credit: 5 }, { accountId: 2, credit: 0 }])).toThrow(BadRequestException);
    expect(() => validateJournalLines([{ accountId: 1 }, { accountId: 2, credit: 5 }])).toThrow(BadRequestException);
    expect(() => validateJournalLines([{ accountId: 1, debit: -5 }, { accountId: 2, credit: -5 }])).toThrow(BadRequestException);
  });
  it('rejects a missing or invalid account id', () => {
    expect(() => validateJournalLines([{ accountId: 0, debit: 5 }, { accountId: 2, credit: 5 }])).toThrow(/account is required/);
  });
});
