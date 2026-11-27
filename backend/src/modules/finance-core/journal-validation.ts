import { BadRequestException } from '@nestjs/common';
import { fromMinor, sumMinor, toMinor } from './money.util';

export interface JournalLineInput {
  accountId: number;
  debit?: number | string;
  credit?: number | string;
  memo?: string;
}

export interface NormalizedLine {
  accountId: number;
  lineNo: number;
  debit: string;   // "0.00" style, for NUMERIC parameters
  credit: string;
  debitMinor: bigint;
  creditMinor: bigint;
  memo: string | null;
}

export interface ValidatedLines {
  lines: NormalizedLine[];
  totalMinor: bigint;
  total: string;
}

/**
 * Pure validation of a set of journal lines. Mirrors the database rules (migration 037) so callers get a clear
 * 400 instead of a constraint error: at least two lines, each line exactly one of debit or credit and > 0,
 * total debit = total credit, total > 0.
 */
export function validateJournalLines(input: JournalLineInput[]): ValidatedLines {
  if (!Array.isArray(input) || input.length < 2) {
    throw new BadRequestException('A journal needs at least two lines');
  }

  const lines: NormalizedLine[] = input.map((l, i) => {
    const n = i + 1;
    if (!Number.isInteger(l?.accountId) || l.accountId <= 0) {
      throw new BadRequestException(`Line ${n}: account is required`);
    }
    const debitMinor = toMinor(l.debit, `Line ${n} debit`);
    const creditMinor = toMinor(l.credit, `Line ${n} credit`);
    if (debitMinor < 0n || creditMinor < 0n) {
      throw new BadRequestException(`Line ${n}: amounts cannot be negative`);
    }
    if ((debitMinor === 0n) === (creditMinor === 0n)) {
      throw new BadRequestException(`Line ${n}: enter either a debit or a credit amount greater than zero, not both or neither`);
    }
    const memo = l.memo ? String(l.memo).slice(0, 255) : null;
    return { accountId: l.accountId, lineNo: n, debit: fromMinor(debitMinor), credit: fromMinor(creditMinor), debitMinor, creditMinor, memo };
  });

  const debit = sumMinor(lines.map(l => l.debitMinor));
  const credit = sumMinor(lines.map(l => l.creditMinor));
  if (debit !== credit) {
    throw new BadRequestException(`Journal is not balanced: debit ${fromMinor(debit)} <> credit ${fromMinor(credit)}`);
  }
  if (debit === 0n) throw new BadRequestException('Journal total must be greater than zero');

  return { lines, totalMinor: debit, total: fromMinor(debit) };
}
