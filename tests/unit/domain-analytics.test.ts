import { createIdentityFxRate, createFxRate } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney } from '@/core/money';
import {
  buildCategorizedTransaction,
  buildTransferTransaction,
  buildUncategorizedTransaction,
  computeBigIntSharePercent,
  computeSignedBigIntPercent,
  derivePeriodAnalytics,
  deriveSelectableMonthKeys,
  deriveTrailingMonthKeys,
  shiftMonthKey,
  type AccountBalanceSnapshot,
  type AccountRef,
  type CategoryRef,
  type TransactionAggregate,
} from '@/domain/transactions';

const LEDGER_ID = '01955555-0000-7000-8000-000000000001' as Uuid;
const BANK_ID = '01955555-0000-7000-8000-000000000010' as Uuid;
const USD_ID = '01955555-0000-7000-8000-000000000011' as Uuid;
const CARD_ID = '01955555-0000-7000-8000-000000000012' as Uuid;
const ARCHIVED_ID = '01955555-0000-7000-8000-000000000013' as Uuid;

const CAT_SALARY = '01955555-0000-7000-8000-000000000101' as Uuid;
const CAT_GROCERIES = '01955555-0000-7000-8000-000000000102' as Uuid;
const CAT_SHOPPING = '01955555-0000-7000-8000-000000000103' as Uuid;

const ACCOUNTS_MAP = new Map<Uuid, AccountRef>([
  [BANK_ID, { id: BANK_ID, ledgerId: LEDGER_ID, kind: 'bank', currency: 'PKR' }],
  [USD_ID, { id: USD_ID, ledgerId: LEDGER_ID, kind: 'savings', currency: 'USD' }],
  [CARD_ID, { id: CARD_ID, ledgerId: LEDGER_ID, kind: 'credit_card', currency: 'PKR' }],
]);

const CATEGORIES_MAP = new Map<Uuid, CategoryRef>([
  [CAT_SALARY, { id: CAT_SALARY, ledgerId: LEDGER_ID, kind: 'income' }],
  [CAT_GROCERIES, { id: CAT_GROCERIES, ledgerId: LEDGER_ID, kind: 'expense' }],
  [CAT_SHOPPING, { id: CAT_SHOPPING, ledgerId: LEDGER_ID, kind: 'expense' }],
]);

const CTX = {
  ledgerId: LEDGER_ID,
  reportingCurrency: 'PKR' as const,
  accountsById: ACCOUNTS_MAP,
  categoriesById: CATEGORIES_MAP,
};

function makeTxId(n: number): Uuid {
  return `01955555-0000-7000-8000-${String(n).padStart(12, '0')}` as Uuid;
}

describe('Domain pure bigint analytics', () => {
  it('shifts month keys cleanly across year boundaries and validates input', () => {
    expect(shiftMonthKey('2026-01', -1)).toBe('2025-12');
    expect(shiftMonthKey('2025-12', 1)).toBe('2026-01');
    expect(shiftMonthKey('2026-12', -5)).toBe('2026-07');
    expect(() => shiftMonthKey('2026-13', 0)).toThrow(RangeError);

    expect(deriveTrailingMonthKeys('2026-02', 4)).toEqual([
      '2025-11',
      '2025-12',
      '2026-01',
      '2026-02',
    ]);
  });

  it('computes exact bigint percentages without floating-point arithmetic', () => {
    expect(computeBigIntSharePercent(0n, 100n)).toBe(0n);
    expect(computeBigIntSharePercent(50n, 0n)).toBe(0n);
    expect(computeBigIntSharePercent(1n, 3n)).toBe(33n);
    expect(computeBigIntSharePercent(2n, 3n)).toBe(67n);

    expect(computeSignedBigIntPercent(50n, 0n)).toBeNull();
    expect(computeSignedBigIntPercent(-25_00n, 100_00n)).toBe(-25n);
    expect(computeSignedBigIntPercent(133_970_00n, 257_500_00n)).toBe(52n);
  });

  it('excludes transfers/voids/opening balances, offsets refunds against spending, and computes month-over-month deltas', () => {
    const pkrIdRate = (d: string) => createIdentityFxRate('PKR', d);

    const opening = buildUncategorizedTransaction(
      {
        id: makeTxId(1),
        ledgerId: LEDGER_ID,
        type: 'opening_balance',
        occurredAt: '2026-10-25T10:00:00Z',
        localDate: '2026-10-25',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        lineId: makeTxId(101),
        amount: createMoney(200_000_00n, 'PKR'),
        fxRate: pkrIdRate('2026-10-25'),
      },
      CTX,
    );

    // November: 100k income, 40k expense
    const novIncome = buildCategorizedTransaction(
      {
        id: makeTxId(2),
        ledgerId: LEDGER_ID,
        type: 'income',
        occurredAt: '2026-11-05T10:00:00Z',
        localDate: '2026-11-05',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: pkrIdRate('2026-11-05'),
        lines: [{ id: makeTxId(102), categoryId: CAT_SALARY, amountMinor: 100_000_00n }],
      },
      CTX,
    );

    const novExpense = buildCategorizedTransaction(
      {
        id: makeTxId(3),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-11-12T10:00:00Z',
        localDate: '2026-11-12',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: pkrIdRate('2026-11-12'),
        lines: [{ id: makeTxId(103), categoryId: CAT_GROCERIES, amountMinor: -40_000_00n }],
      },
      CTX,
    );

    // December: 200k income, 30k groceries, 20k shopping - 5k shopping refund = 45k net expense
    // Plus 50k PKR->PKR transfer (card payoff) and 28k PKR->USD transfer + 1 voided expense
    const decIncome = buildCategorizedTransaction(
      {
        id: makeTxId(4),
        ledgerId: LEDGER_ID,
        type: 'income',
        occurredAt: '2026-12-01T10:00:00Z',
        localDate: '2026-12-01',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: pkrIdRate('2026-12-01'),
        lines: [{ id: makeTxId(104), categoryId: CAT_SALARY, amountMinor: 200_000_00n }],
      },
      CTX,
    );

    const decGroceries = buildCategorizedTransaction(
      {
        id: makeTxId(5),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-12-03T10:00:00Z',
        localDate: '2026-12-03',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: pkrIdRate('2026-12-03'),
        lines: [{ id: makeTxId(105), categoryId: CAT_GROCERIES, amountMinor: -30_000_00n }],
      },
      CTX,
    );

    const decShopping = buildCategorizedTransaction(
      {
        id: makeTxId(6),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-12-04T10:00:00Z',
        localDate: '2026-12-04',
        timezone: 'Asia/Karachi',
        accountId: CARD_ID,
        fxRate: pkrIdRate('2026-12-04'),
        lines: [{ id: makeTxId(106), categoryId: CAT_SHOPPING, amountMinor: -20_000_00n }],
      },
      CTX,
    );

    const decRefund = buildCategorizedTransaction(
      {
        id: makeTxId(7),
        ledgerId: LEDGER_ID,
        type: 'refund',
        occurredAt: '2026-12-05T10:00:00Z',
        localDate: '2026-12-05',
        timezone: 'Asia/Karachi',
        accountId: CARD_ID,
        fxRate: pkrIdRate('2026-12-05'),
        lines: [{ id: makeTxId(107), categoryId: CAT_SHOPPING, amountMinor: 5_000_00n }],
      },
      CTX,
    );

    const decCardPayoff = buildTransferTransaction(
      {
        id: makeTxId(8),
        ledgerId: LEDGER_ID,
        occurredAt: '2026-12-06T10:00:00Z',
        localDate: '2026-12-06',
        timezone: 'Asia/Karachi',
        fromAccountId: BANK_ID,
        toAccountId: CARD_ID,
        outLineId: makeTxId(108),
        inLineId: makeTxId(109),
        outAmount: createMoney(15_000_00n, 'PKR'),
        inAmount: createMoney(15_000_00n, 'PKR'),
        outFxRate: pkrIdRate('2026-12-06'),
        inFxRate: pkrIdRate('2026-12-06'),
      },
      CTX,
    );

    const decFxTransfer = buildTransferTransaction(
      {
        id: makeTxId(9),
        ledgerId: LEDGER_ID,
        occurredAt: '2026-12-07T10:00:00Z',
        localDate: '2026-12-07',
        timezone: 'Asia/Karachi',
        fromAccountId: BANK_ID,
        toAccountId: USD_ID,
        outLineId: makeTxId(110),
        inLineId: makeTxId(111),
        outAmount: createMoney(28_000_00n, 'PKR'),
        inAmount: createMoney(100_00n, 'USD'),
        outFxRate: pkrIdRate('2026-12-07'),
        inFxRate: createFxRate({
          base: 'USD',
          quote: 'PKR',
          rate: '280',
          source: 'implied_transfer',
          date: '2026-12-07',
        }),
      },
      CTX,
    );

    const decVoidExpense: TransactionAggregate = {
      ...buildCategorizedTransaction(
        {
          id: makeTxId(10),
          ledgerId: LEDGER_ID,
          type: 'expense',
          occurredAt: '2026-12-08T10:00:00Z',
          localDate: '2026-12-08',
          timezone: 'Asia/Karachi',
          accountId: BANK_ID,
          fxRate: pkrIdRate('2026-12-08'),
          lines: [{ id: makeTxId(112), categoryId: CAT_GROCERIES, amountMinor: -99_000_00n }],
        },
        CTX,
      ),
      status: 'void',
    };

    const txs = [
      opening,
      novIncome,
      novExpense,
      decIncome,
      decGroceries,
      decShopping,
      decRefund,
      decCardPayoff,
      decFxTransfer,
      decVoidExpense,
    ];

    // Selectable months excludes opening-balance-only October
    expect(deriveSelectableMonthKeys(txs, '2026-12')).toEqual(['2026-12', '2026-11']);

    const accountSnapshots: AccountBalanceSnapshot[] = [
      {
        accountId: BANK_ID,
        currency: 'PKR',
        kind: 'bank',
        includeInNetWorth: true,
        archived: false,
        nativeBalance: createMoney(300_000_00n, 'PKR'),
        reportingBalance: createMoney(300_000_00n, 'PKR'),
      },
      {
        accountId: USD_ID,
        currency: 'USD',
        kind: 'savings',
        includeInNetWorth: true,
        archived: false,
        nativeBalance: createMoney(200_00n, 'USD'),
        reportingBalance: createMoney(56_000_00n, 'PKR'),
      },
      {
        accountId: CARD_ID,
        currency: 'PKR',
        kind: 'credit_card',
        includeInNetWorth: true,
        archived: false,
        nativeBalance: createMoney(-44_000_00n, 'PKR'),
        reportingBalance: createMoney(-44_000_00n, 'PKR'),
      },
      {
        accountId: ARCHIVED_ID,
        currency: 'PKR',
        kind: 'cash',
        includeInNetWorth: true,
        archived: true,
        nativeBalance: createMoney(50_000_00n, 'PKR'),
        reportingBalance: createMoney(50_000_00n, 'PKR'),
      },
    ];

    const dec = derivePeriodAnalytics({
      transactions: txs,
      accounts: accountSnapshots,
      reportingCurrency: 'PKR',
      period: { kind: 'month', monthKey: '2026-12' },
      currentMonthKey: '2026-12',
      trendMonths: 3,
    });

    // Cash flow invariants
    expect(dec.cashFlow.totalIncome.amountMinor).toBe(200_000_00n);
    expect(dec.grossExpense.amountMinor).toBe(50_000_00n);
    expect(dec.totalRefunds.amountMinor).toBe(5_000_00n);
    expect(dec.cashFlow.totalExpense.amountMinor).toBe(45_000_00n);
    expect(dec.cashFlow.netCashFlow.amountMinor).toBe(155_000_00n);
    expect(dec.savingsRatePercent).toBe(78n); // 155 / 200 = 77.5% -> 78% half-up
    expect(dec.cashFlow.excludedTransferCount).toBe(2);
    expect(dec.excludedTransferVolume.amountMinor).toBe(43_000_00n); // 15k + 28k
    expect(dec.activeCashFlowTxCount).toBe(4); // income + groceries + shopping + refund

    // Category breakdown reflects refund offset on Shopping (20k - 5k = 15k)
    expect(dec.expenseCategories).toHaveLength(2);
    expect(dec.expenseCategories[0]!.categoryId).toBe(CAT_GROCERIES);
    expect(dec.expenseCategories[0]!.netAmount.amountMinor).toBe(30_000_00n);
    expect(dec.expenseCategories[0]!.sharePercent).toBe(67n);
    expect(dec.expenseCategories[1]!.categoryId).toBe(CAT_SHOPPING);
    expect(dec.expenseCategories[1]!.grossExpense.amountMinor).toBe(20_000_00n);
    expect(dec.expenseCategories[1]!.refundOffset.amountMinor).toBe(5_000_00n);
    expect(dec.expenseCategories[1]!.netAmount.amountMinor).toBe(15_000_00n);
    expect(dec.expenseCategories[1]!.transactionCount).toBe(2);
    expect(dec.expenseCategories[1]!.sharePercent).toBe(33n);

    // Month-over-month delta vs November (45k vs 40k = +5k = +13% rounded)
    expect(dec.previousComparison?.hasPreviousData).toBe(true);
    expect(dec.previousComparison?.previousMonthKey).toBe('2026-11');
    expect(dec.previousComparison?.expenseDelta.amountMinor).toBe(5_000_00n);
    expect(dec.previousComparison?.expenseDeltaPercent).toBe(13n);

    // 3-month trend series [Oct, Nov, Dec]
    expect(dec.monthlyTrend.map((p) => p.monthKey)).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(dec.monthlyTrend[0]!.totalIncome.amountMinor).toBe(0n); // opening balance excluded
    expect(dec.monthlyTrend[1]!.totalExpense.amountMinor).toBe(40_000_00n);
    expect(dec.monthlyTrend[2]!.totalExpense.amountMinor).toBe(45_000_00n);

    // Currency & account distribution excludes archived account and preserves native + reporting FX
    expect(dec.accountDistribution).toHaveLength(3);
    expect(dec.accountDistribution.some((a) => a.accountId === ARCHIVED_ID)).toBe(false);
    expect(dec.currencyDistribution).toHaveLength(2);
    // Gross exposure = 300k + 56k + 44k = 400k; PKR net = 256k (64%), USD = 56k (14%)
    const pkrDist = dec.currencyDistribution.find((c) => c.currency === 'PKR')!;
    const usdDist = dec.currencyDistribution.find((c) => c.currency === 'USD')!;
    expect(pkrDist.accountCount).toBe(2);
    expect(pkrDist.assetReporting.amountMinor).toBe(300_000_00n);
    expect(pkrDist.liabilityReporting.amountMinor).toBe(44_000_00n);
    expect(pkrDist.reportingTotal.amountMinor).toBe(256_000_00n);
    expect(usdDist.nativeTotal.amountMinor).toBe(200_00n);
    expect(usdDist.reportingTotal.amountMinor).toBe(56_000_00n);

    // All-time aggregation sums November + December
    const allTime = derivePeriodAnalytics({
      transactions: txs,
      accounts: accountSnapshots,
      reportingCurrency: 'PKR',
      period: { kind: 'all' },
      currentMonthKey: '2026-12',
    });
    expect(allTime.previousComparison).toBeNull();
    expect(allTime.cashFlow.totalIncome.amountMinor).toBe(300_000_00n);
    expect(allTime.cashFlow.totalExpense.amountMinor).toBe(85_000_00n);
  });
});
