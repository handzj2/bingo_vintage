import { BadRequestException } from '@nestjs/common';
import { FinTxnType } from './entities/fin-transaction.entity';
import { FinJournalType } from '../finance-core/entities/fin-journal.entity';
import { fromMinor, toMinor } from '../finance-core/money.util';

/**
 * Accounting treatment of each Financial Operations event (specification §3.4).
 * Pure functions: no database access, so the treatment can be unit-tested and reviewed by the accountant.
 * Account ids are never hardcoded: they are resolved per tenant by account subtype.
 */
export interface OperationAccounts {
  cashDrawer?: number;          // 1000 Cash Drawers (control)
  bank?: number;                // 1100 Bank accounts
  officerHeldCash?: number;     // 1200 Officer-held cash
  clientDepositLiability?: number; // 2000
  finesPayable?: number;        // 2100
  finesIncome?: number;         // 4000
  otherIncome?: number;         // 4100
  operatingExpense?: number;    // 5000
}

export interface MappedLine { accountId: number; debit: string; credit: string; memo?: string }

function need(id: number | undefined, label: string): number {
  if (!id) throw new BadRequestException(`No ${label} account is set up for this tenant, so the entry cannot be journalled`);
  return id;
}

function dr(accountId: number, minor: bigint, memo?: string): MappedLine {
  return { accountId, debit: fromMinor(minor), credit: '0.00', memo };
}
function cr(accountId: number, minor: bigint, memo?: string): MappedLine {
  return { accountId, debit: '0.00', credit: fromMinor(minor), memo };
}

export function journalTypeFor(type: FinTxnType): FinJournalType {
  switch (type) {
    case FinTxnType.MONEY_IN: return FinJournalType.MONEY_IN;
    case FinTxnType.MONEY_OUT: return FinJournalType.MONEY_OUT;
    case FinTxnType.TRANSFER: return FinJournalType.TRANSFER;
    case FinTxnType.DEPOSIT: return FinJournalType.DEPOSIT;
    case FinTxnType.REFUND: return FinJournalType.REFUND;
    case FinTxnType.FINE: return FinJournalType.FINE;
    default: return FinJournalType.OTHER;
  }
}

/**
 * Journal lines for one transaction.
 *  - hasDrawer: the physical side is a cash drawer (otherwise bank / mobile money).
 *  - onBehalf: a fine collected for a third party is a liability, not income.
 *  - transfer legs are given explicitly (fromAccountId / toAccountId): a transfer is never income or expense.
 */
export function mapTransactionLines(p: {
  type: FinTxnType;
  amount: number | string;
  hasDrawer: boolean;
  onBehalf?: boolean;
  fromAccountId?: number | null;
  toAccountId?: number | null;
  accounts: OperationAccounts;
}): MappedLine[] {
  const m = toMinor(p.amount, 'Amount');
  if (m <= 0n) throw new BadRequestException('Amount must be positive');
  const a = p.accounts;
  const physical = (): number => (p.hasDrawer ? need(a.cashDrawer, 'cash drawer') : need(a.bank, 'bank'));

  switch (p.type) {
    case FinTxnType.MONEY_IN:
    case FinTxnType.OTHER:
      return [dr(physical(), m), cr(need(a.otherIncome, 'other income'), m)];
    case FinTxnType.FINE:
      return [dr(physical(), m), cr(p.onBehalf ? need(a.finesPayable, 'fines payable') : need(a.finesIncome, 'fines income'), m)];
    case FinTxnType.DEPOSIT:
      return [dr(physical(), m), cr(need(a.clientDepositLiability, 'client deposit liability'), m)];
    case FinTxnType.REFUND:
      return [dr(need(a.clientDepositLiability, 'client deposit liability'), m), cr(physical(), m)];
    case FinTxnType.MONEY_OUT:
      return [dr(need(a.operatingExpense, 'operating expense'), m), cr(physical(), m)];
    case FinTxnType.TRANSFER: {
      if (!p.fromAccountId || !p.toAccountId || p.fromAccountId === p.toAccountId) {
        throw new BadRequestException('A transfer needs two different accounts');
      }
      return [dr(p.toAccountId, m, 'Transfer in'), cr(p.fromAccountId, m, 'Transfer out')];
    }
    default:
      throw new BadRequestException(`${p.type} has no direct journal mapping`);
  }
}

/** The mirror image of a set of lines (a reversal). */
export function mirrorLines(lines: MappedLine[]): MappedLine[] {
  return lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit, memo: `Reversal${l.memo ? ': ' + l.memo : ''}` }));
}

/**
 * Journal for a confirmed remittance. Cash enters the drawer only for the amount ACTUALLY received.
 * Any shortage stays with the officer (officer-held cash) until resolved; an excess is refused upstream.
 * Credits recognise each collection by its type (fine income / fines payable / other income).
 */
export function mapRemittanceLines(p: {
  actual: number | string;
  declared: number | string;
  credits: { kind: 'FINE_INCOME' | 'FINE_PAYABLE' | 'OTHER_INCOME'; amount: number | string }[];
  accounts: OperationAccounts;
}): MappedLine[] {
  const actual = toMinor(p.actual, 'Actual amount');
  const declared = toMinor(p.declared, 'Declared amount');
  if (actual <= 0n) throw new BadRequestException('Actual amount must be positive');
  if (actual > declared) throw new BadRequestException('The amount received cannot exceed the declared amount');
  const a = p.accounts;

  const sumCredits = p.credits.reduce((s, c) => s + toMinor(c.amount, 'Collection amount'), 0n);
  if (sumCredits !== declared) throw new BadRequestException('Collections do not add up to the declared amount');

  const lines: MappedLine[] = [dr(need(a.cashDrawer, 'cash drawer'), actual, 'Cash received from officer')];
  const shortage = declared - actual;
  if (shortage > 0n) lines.push(dr(need(a.officerHeldCash, 'officer-held cash'), shortage, 'Shortage held by officer'));

  const byAccount = new Map<number, bigint>();
  for (const c of p.credits) {
    const id = c.kind === 'FINE_INCOME' ? need(a.finesIncome, 'fines income')
      : c.kind === 'FINE_PAYABLE' ? need(a.finesPayable, 'fines payable')
      : need(a.otherIncome, 'other income');
    byAccount.set(id, (byAccount.get(id) ?? 0n) + toMinor(c.amount, 'Collection amount'));
  }
  for (const [id, minor] of byAccount) lines.push(cr(id, minor, 'Field collection'));
  return lines;
}
