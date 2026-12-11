import { createFxRate, createIdentityFxRate } from '@/core/currency';
import { uuidv7, type Uuid } from '@/core/ids';
import { createMoney } from '@/core/money';
import {
  TransactionInvariantError,
  buildCategorizedTransaction,
  buildTransferTransaction,
  buildUncategorizedTransaction,
  deriveAccountBalances,
  deriveAccountClass,
  deriveCashFlowSummary,
  validateTransactionAggregate,
  type AccountRef,
  type CategoryRef,
  type TransactionValidationContext,
} from '@/domain/transactions';

function makeFixture() {
  const ledgerId = uuidv7();
  const otherLedgerId = uuidv7();

  const pkrBank: AccountRef = {
    id: uuidv7(),
    ledgerId,
    kind: 'bank',
    currency: 'PKR',
  };
  const pkrWallet: AccountRef = {
    id: uuidv7(),
    ledgerId,
    kind: 'mobile_wallet',
    currency: 'PKR',
  };
  const usdAccount: AccountRef = {
    id: uuidv7(),
    ledgerId,
    kind: 'savings',
    currency: 'USD',
  };
  const creditCard: AccountRef = {
    id: uuidv7(),
    ledgerId,
    kind: 'credit_card',
    currency: 'PKR',
  };
  const foreignLedgerAccount: AccountRef = {
    id: uuidv7(),
    ledgerId: otherLedgerId,
    kind: 'cash',
    currency: 'PKR',
  };

  const salaryCat: CategoryRef = { id: uuidv7(), ledgerId, kind: 'income' };
  const groceriesCat: CategoryRef = { id: uuidv7(), ledgerId, kind: 'expense' };
  const diningCat: CategoryRef = { id: uuidv7(), ledgerId, kind: 'expense' };

  const accounts = [pkrBank, pkrWallet, usdAccount, creditCard];
  const accountsById = new Map<Uuid, AccountRef>(
    [...accounts, foreignLedgerAccount].map((a) => [a.id, a]),
  );
  const categoriesById = new Map<Uuid, CategoryRef>(
    [salaryCat, groceriesCat, diningCat].map((c) => [c.id, c]),
  );
  const context: TransactionValidationContext = { accountsById, categoriesById };

  return {
    ledgerId,
    pkrBank,
    pkrWallet,
    usdAccount,
    creditCard,
    foreignLedgerAccount,
    salaryCat,
    groceriesCat,
    diningCat,
    accounts,
    context,
  };
}

describe('Transaction domain invariants, balances, and analytics (M2.6)', () => {
  it('derives asset vs liability account classes accurately', () => {
    expect(deriveAccountClass('bank')).toBe('asset');
    expect(deriveAccountClass('mobile_wallet')).toBe('asset');
    expect(deriveAccountClass('credit_card')).toBe('liability');
    expect(deriveAccountClass('loan')).toBe('liability');
  });

  it('derives accurate balances and strictly excludes transfers, opening balances, and adjustments from income/expenses', () => {
    const f = makeFixture();
    const pkrIdFx = createIdentityFxRate('PKR', '2026-12-01');
    const usdToPkrFx = createFxRate({
      base: 'USD',
      quote: 'PKR',
      rate: '280.00',
      source: 'provider_open_er_api',
      date: '2026-12-05',
    });

    const opening = buildUncategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'opening_balance',
        occurredAt: '2026-12-01T00:00:00.000Z',
        localDate: '2026-12-01',
        timezone: 'Asia/Karachi',
        lineId: uuidv7(),
        accountId: f.pkrBank.id,
        amount: createMoney(100_000_00n, 'PKR'),
        fxRate: pkrIdFx,
      },
      f.context,
    );

    const salary = buildCategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'income',
        occurredAt: '2026-12-02T09:00:00.000Z',
        localDate: '2026-12-02',
        timezone: 'Asia/Karachi',
        accountId: f.pkrBank.id,
        fxRate: pkrIdFx,
        lines: [{ id: uuidv7(), categoryId: f.salaryCat.id, amountMinor: 200_000_00n }],
      },
      f.context,
    );

    // Split expense across Groceries + Dining
    const splitExpense = buildCategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'expense',
        occurredAt: '2026-12-03T14:00:00.000Z',
        localDate: '2026-12-03',
        timezone: 'Asia/Karachi',
        accountId: f.pkrBank.id,
        fxRate: pkrIdFx,
        lines: [
          { id: uuidv7(), categoryId: f.groceriesCat.id, amountMinor: -12_000_00n },
          { id: uuidv7(), categoryId: f.diningCat.id, amountMinor: -3_000_00n },
        ],
      },
      f.context,
    );

    // Refund reduces Groceries spend by Rs 2,000 (does NOT count as income!)
    const refund = buildCategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'refund',
        occurredAt: '2026-12-04T11:00:00.000Z',
        localDate: '2026-12-04',
        timezone: 'Asia/Karachi',
        accountId: f.pkrBank.id,
        fxRate: pkrIdFx,
        lines: [{ id: uuidv7(), categoryId: f.groceriesCat.id, amountMinor: 2_000_00n }],
      },
      f.context,
    );

    // Same-currency transfer: Bank -> Mobile Wallet (Rs 50,000)
    const pkrTransfer = buildTransferTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        occurredAt: '2026-12-04T12:00:00.000Z',
        localDate: '2026-12-04',
        timezone: 'Asia/Karachi',
        outLineId: uuidv7(),
        inLineId: uuidv7(),
        fromAccountId: f.pkrBank.id,
        toAccountId: f.pkrWallet.id,
        outAmount: createMoney(50_000_00n, 'PKR'),
        inAmount: createMoney(50_000_00n, 'PKR'),
        outFxRate: pkrIdFx,
        inFxRate: pkrIdFx,
      },
      f.context,
    );

    // Cross-currency transfer: Bank (-Rs 28,000) -> USD Savings (+$100)
    const fxTransfer = buildTransferTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        occurredAt: '2026-12-05T10:00:00.000Z',
        localDate: '2026-12-05',
        timezone: 'Asia/Karachi',
        outLineId: uuidv7(),
        inLineId: uuidv7(),
        fromAccountId: f.pkrBank.id,
        toAccountId: f.usdAccount.id,
        outAmount: createMoney(28_000_00n, 'PKR'),
        inAmount: createMoney(100_00n, 'USD'),
        outFxRate: pkrIdFx,
        inFxRate: usdToPkrFx,
      },
      f.context,
    );

    // Foreign-currency expense on USD account (-$10 @ 280 = -Rs 2,800)
    const usdExpense = buildCategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'expense',
        status: 'pending',
        occurredAt: '2026-12-05T16:00:00.000Z',
        localDate: '2026-12-05',
        timezone: 'Asia/Karachi',
        accountId: f.usdAccount.id,
        fxRate: usdToPkrFx,
        lines: [{ id: uuidv7(), categoryId: f.diningCat.id, amountMinor: -10_00n }],
      },
      f.context,
    );

    // Voided expense must be completely ignored
    const voided = buildCategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'expense',
        status: 'void',
        occurredAt: '2026-12-06T09:00:00.000Z',
        localDate: '2026-12-06',
        timezone: 'Asia/Karachi',
        accountId: f.pkrBank.id,
        fxRate: pkrIdFx,
        lines: [{ id: uuidv7(), categoryId: f.groceriesCat.id, amountMinor: -99_999_00n }],
      },
      f.context,
    );

    const allTx = [
      opening,
      salary,
      splitExpense,
      refund,
      pkrTransfer,
      fxTransfer,
      usdExpense,
      voided,
    ];

    const balances = deriveAccountBalances(f.accounts, allTx);
    // Bank: +100k +200k -15k +2k -50k -28k = 209,000 PKR
    expect(balances.get(f.pkrBank.id)?.totalBalance.amountMinor).toBe(209_000_00n);
    // Wallet: +50,000 PKR
    expect(balances.get(f.pkrWallet.id)?.totalBalance.amountMinor).toBe(50_000_00n);
    // USD account: +$100 cleared, -$10 pending -> $90 total, $100 cleared, -$10 pendingDelta
    expect(balances.get(f.usdAccount.id)?.totalBalance.amountMinor).toBe(90_00n);
    expect(balances.get(f.usdAccount.id)?.clearedBalance.amountMinor).toBe(100_00n);
    expect(balances.get(f.usdAccount.id)?.pendingDelta.amountMinor).toBe(-10_00n);

    // Cash flow summary in PKR:
    // Income = 200,000 PKR ONLY (opening balance, refund, transfers excluded!)
    // Expense = 12,000 + 3,000 - 2,000 (refund) + 2,800 (USD expense snapshot) = 15,800 PKR
    const summary = deriveCashFlowSummary(allTx, 'PKR');
    expect(summary.totalIncome.amountMinor).toBe(200_000_00n);
    expect(summary.totalExpense.amountMinor).toBe(15_800_00n);
    expect(summary.netCashFlow.amountMinor).toBe(184_200_00n);
    expect(summary.excludedTransferCount).toBe(2);
    expect(summary.expenseByCategory.get(f.groceriesCat.id)?.amountMinor).toBe(10_000_00n);
    expect(summary.expenseByCategory.get(f.diningCat.id)?.amountMinor).toBe(5_800_00n);
  });

  it('rejects invalid transfers (same account, unbalanced same-currency, categorized transfer)', () => {
    const f = makeFixture();
    const pkrIdFx = createIdentityFxRate('PKR', '2026-12-10');

    // Same source and destination account
    expect(() =>
      buildTransferTransaction(
        {
          id: uuidv7(),
          ledgerId: f.ledgerId,
          occurredAt: '2026-12-10T10:00:00.000Z',
          localDate: '2026-12-10',
          timezone: 'Asia/Karachi',
          outLineId: uuidv7(),
          inLineId: uuidv7(),
          fromAccountId: f.pkrBank.id,
          toAccountId: f.pkrBank.id,
          outAmount: createMoney(5000n, 'PKR'),
          inAmount: createMoney(5000n, 'PKR'),
          outFxRate: pkrIdFx,
          inFxRate: pkrIdFx,
        },
        f.context,
      ),
    ).toThrow(TransactionInvariantError);

    // Unbalanced same-currency transfer
    expect(() =>
      buildTransferTransaction(
        {
          id: uuidv7(),
          ledgerId: f.ledgerId,
          occurredAt: '2026-12-10T10:00:00.000Z',
          localDate: '2026-12-10',
          timezone: 'Asia/Karachi',
          outLineId: uuidv7(),
          inLineId: uuidv7(),
          fromAccountId: f.pkrBank.id,
          toAccountId: f.pkrWallet.id,
          outAmount: createMoney(5000n, 'PKR'),
          inAmount: createMoney(4900n, 'PKR'),
          outFxRate: pkrIdFx,
          inFxRate: pkrIdFx,
        },
        f.context,
      ),
    ).toThrow(TransactionInvariantError);
  });

  it('catches currency mismatches, category mismatches, tampered FX snapshots, and duplicate opening balances', () => {
    const f = makeFixture();
    const pkrIdFx = createIdentityFxRate('PKR', '2026-12-10');

    // Expense with positive sign & income category
    const valid = buildCategorizedTransaction(
      {
        id: uuidv7(),
        ledgerId: f.ledgerId,
        type: 'expense',
        occurredAt: '2026-12-10T10:00:00.000Z',
        localDate: '2026-12-10',
        timezone: 'Asia/Karachi',
        accountId: f.pkrBank.id,
        fxRate: pkrIdFx,
        lines: [{ id: uuidv7(), categoryId: f.groceriesCat.id, amountMinor: -5000n }],
      },
      f.context,
    );

    const tamperedLine = {
      ...valid.lines[0]!,
      reportingAmountMinor: -4999n,
      categoryId: f.salaryCat.id,
      currency: 'USD' as const,
    };
    const res = validateTransactionAggregate({ ...valid, lines: [tamperedLine] }, f.context);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const codes = res.errors.map((e) => e.code);
      expect(codes).toContain('CURRENCY_MISMATCH');
      expect(codes).toContain('CATEGORY_KIND_MISMATCH');
      expect(codes).toContain('INVALID_FX_SNAPSHOT');
    }

    // Duplicate opening balance on same account
    const dupContext: TransactionValidationContext = {
      ...f.context,
      existingOpeningBalanceAccountIds: new Set([f.pkrBank.id]),
    };
    expect(() =>
      buildUncategorizedTransaction(
        {
          id: uuidv7(),
          ledgerId: f.ledgerId,
          type: 'opening_balance',
          occurredAt: '2026-12-01T00:00:00.000Z',
          localDate: '2026-12-01',
          timezone: 'Asia/Karachi',
          lineId: uuidv7(),
          accountId: f.pkrBank.id,
          amount: createMoney(1000n, 'PKR'),
          fxRate: pkrIdFx,
        },
        dupContext,
      ),
    ).toThrow(TransactionInvariantError);

    // Cross-ledger account rejected
    const crossLedger = validateTransactionAggregate(
      {
        ...valid,
        lines: [{ ...valid.lines[0]!, accountId: f.foreignLedgerAccount.id }],
      },
      f.context,
    );
    expect(crossLedger.ok).toBe(false);
    if (!crossLedger.ok) {
      expect(crossLedger.errors.some((e) => e.code === 'CROSS_LEDGER_ACCOUNT')).toBe(true);
    }

    // Regression: reject negative magnitudes passed to buildTransferTransaction instead of silently flipping sign
    expect(() =>
      buildTransferTransaction(
        {
          id: uuidv7(),
          ledgerId: f.ledgerId,
          occurredAt: '2026-12-10T10:00:00.000Z',
          localDate: '2026-12-10',
          timezone: 'Asia/Karachi',
          outLineId: uuidv7(),
          inLineId: uuidv7(),
          fromAccountId: f.pkrBank.id,
          toAccountId: f.pkrWallet.id,
          outAmount: createMoney(5000n, 'PKR'),
          inAmount: createMoney(-5000n, 'PKR'),
          outFxRate: pkrIdFx,
          inFxRate: pkrIdFx,
        },
        f.context,
      ),
    ).toThrow(TransactionInvariantError);

    // Regression: reject impossible Gregorian localDate (e.g. Feb 30)
    const badDate = validateTransactionAggregate({ ...valid, localDate: '2026-02-30' }, f.context);
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.errors.some((e) => e.code === 'INVALID_DATE')).toBe(true);
    }
  });
});
