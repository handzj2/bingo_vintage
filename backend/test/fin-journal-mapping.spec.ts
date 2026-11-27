/** Run: npx jest test/fin-journal-mapping.spec.ts  (no database; imports the production mapping code) */
import { BadRequestException } from '@nestjs/common';
import { FinTxnType } from '../src/modules/financial-operations/entities/fin-transaction.entity';
import {
  mapTransactionLines, mapRemittanceLines, mirrorLines, OperationAccounts,
} from '../src/modules/financial-operations/fin-journal-mapping';
import { toMinor } from '../src/modules/finance-core/money.util';

const A: OperationAccounts = {
  cashDrawer: 1, bank: 2, officerHeldCash: 3, clientDepositLiability: 4, finesPayable: 5,
  finesIncome: 6, otherIncome: 7, operatingExpense: 8,
};

const totals = (lines: { debit: string; credit: string }[]) => ({
  d: lines.reduce((s, l) => s + toMinor(l.debit), 0n),
  c: lines.reduce((s, l) => s + toMinor(l.credit), 0n),
});
const acct = (lines: { accountId: number; debit: string; credit: string }[], side: 'debit' | 'credit') =>
  lines.filter((l) => toMinor(l[side]) > 0n).map((l) => l.accountId);

describe('accounting treatment of financial operations', () => {
  it('money in: Dr cash drawer, Cr other income', () => {
    const l = mapTransactionLines({ type: FinTxnType.MONEY_IN, amount: 1000.5, hasDrawer: true, accounts: A });
    expect(acct(l, 'debit')[0]).toBe(1);
    expect(acct(l, 'credit')[0]).toBe(7);
  });
  it('without a drawer the receiving side is the bank account, never cash', () => {
    const l = mapTransactionLines({ type: FinTxnType.MONEY_IN, amount: 10, hasDrawer: false, accounts: A });
    expect(acct(l, 'debit')[0]).toBe(2);
  });
  it('a deposit is a liability, not income', () => {
    const l = mapTransactionLines({ type: FinTxnType.DEPOSIT, amount: 500, hasDrawer: true, accounts: A });
    expect(acct(l, 'credit')[0]).toBe(4);
  });
  it('a refund releases the liability and pays cash out', () => {
    const l = mapTransactionLines({ type: FinTxnType.REFUND, amount: 500, hasDrawer: true, accounts: A });
    expect(acct(l, 'debit')[0]).toBe(4);
    expect(acct(l, 'credit')[0]).toBe(1);
  });
  it('a business fine is income; a fine collected for another party is a payable', () => {
    expect(acct(mapTransactionLines({ type: FinTxnType.FINE, amount: 5, hasDrawer: true, accounts: A }), 'credit')[0]).toBe(6);
    expect(acct(mapTransactionLines({ type: FinTxnType.FINE, amount: 5, hasDrawer: true, onBehalf: true, accounts: A }), 'credit')[0]).toBe(5);
  });
  it('a payment is an expense paid from cash', () => {
    const l = mapTransactionLines({ type: FinTxnType.MONEY_OUT, amount: 20, hasDrawer: true, accounts: A });
    expect(acct(l, 'debit')[0]).toBe(8);
    expect(acct(l, 'credit')[0]).toBe(1);
  });
  it('a transfer debits the destination and credits the source and touches no income or expense', () => {
    const l = mapTransactionLines({ type: FinTxnType.TRANSFER, amount: 300, hasDrawer: true, fromAccountId: 1, toAccountId: 2, accounts: A });
    expect(acct(l, 'debit')[0]).toBe(2);
    expect(acct(l, 'credit')[0]).toBe(1);
    expect(l.some((x) => [6, 7, 8].includes(x.accountId))).toBe(false);
  });
  it('rejects a transfer between the same account and a zero amount', () => {
    expect(() => mapTransactionLines({ type: FinTxnType.TRANSFER, amount: 1, hasDrawer: true, fromAccountId: 1, toAccountId: 1, accounts: A })).toThrow(BadRequestException);
    expect(() => mapTransactionLines({ type: FinTxnType.MONEY_IN, amount: 0, hasDrawer: true, accounts: A })).toThrow(BadRequestException);
  });
  it('refuses to journal when a needed account is missing instead of guessing', () => {
    expect(() => mapTransactionLines({ type: FinTxnType.DEPOSIT, amount: 1, hasDrawer: true, accounts: { ...A, clientDepositLiability: undefined } })).toThrow(BadRequestException);
  });
  it('every mapped journal balances exactly, including odd cents', () => {
    for (const type of [FinTxnType.MONEY_IN, FinTxnType.DEPOSIT, FinTxnType.REFUND, FinTxnType.FINE, FinTxnType.MONEY_OUT]) {
      const t = totals(mapTransactionLines({ type, amount: '1234567.89', hasDrawer: true, accounts: A }));
      expect(t.d === t.c).toBe(true);
    }
  });
  it('a reversal is the exact mirror and also balances', () => {
    const l = mapTransactionLines({ type: FinTxnType.DEPOSIT, amount: 77.7, hasDrawer: true, accounts: A });
    const m = mirrorLines(l);
    expect(acct(m, 'credit')[0]).toBe(1);
    expect(acct(m, 'debit')[0]).toBe(4);
    const t = totals(m);
    expect(t.d === t.c).toBe(true);
  });
});

describe('remittance journal', () => {
  const credits = [{ kind: 'FINE_INCOME' as const, amount: 60 }, { kind: 'OTHER_INCOME' as const, amount: 40 }];
  it('full remittance: all cash into the drawer, nothing left with the officer', () => {
    const l = mapRemittanceLines({ actual: 100, declared: 100, credits, accounts: A });
    const t = totals(l);
    expect(t.d === t.c).toBe(true);
    expect(l.some((x) => x.accountId === 3)).toBe(false);
  });
  it('shortage: cash is the ACTUAL amount, the shortage stays with the officer, and it balances', () => {
    const l = mapRemittanceLines({ actual: 90, declared: 100, credits, accounts: A });
    const cash = l.find((x) => x.accountId === 1);
    const held = l.find((x) => x.accountId === 3);
    expect(toMinor(cash!.debit)).toBe(9000n);
    expect(toMinor(held!.debit)).toBe(1000n);
    const t = totals(l);
    expect(t.d === t.c).toBe(true);
  });
  it('refuses an excess, a zero receipt, and collections that do not add up', () => {
    expect(() => mapRemittanceLines({ actual: 101, declared: 100, credits, accounts: A })).toThrow(BadRequestException);
    expect(() => mapRemittanceLines({ actual: 0, declared: 100, credits, accounts: A })).toThrow(BadRequestException);
    expect(() => mapRemittanceLines({ actual: 100, declared: 100, credits: [{ kind: 'OTHER_INCOME', amount: 99 }], accounts: A })).toThrow(BadRequestException);
  });
});
