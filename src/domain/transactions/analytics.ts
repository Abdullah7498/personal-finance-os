/**
 * Pure bigint period analytics, category breakdowns, trend series, and currency/account
 * distribution aggregations (ADR-0010, ADR-0011, ADR-0014).
 *
 * Financial invariants guaranteed:
 *  - Zero floating-point arithmetic (all money totals, shares, and deltas use exact bigint math).
 *  - Void and soft-deleted transactions are strictly excluded.
 *  - Internal transfers, opening balances, and reconciliation adjustments NEVER inflate
 *    income or expense totals (excluded transfer count and volume are tracked separately).
 *  - Refunds reduce net spending in their expense category rather than inflating income.
 *  - Historical reportingAmountMinor FX snapshots are preserved verbatim.
 */
import type { CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { absBigInt, createMoney, CurrencyMismatchError, type Money } from '@/core/money';
import {
  deriveCashFlowSummary,
  isTransactionActive,
  type CashFlowSummary,
} from '@/domain/transactions/ledger';
import {
  deriveAccountClass,
  type AccountClass,
  type AccountKind,
  type TransactionAggregate,
} from '@/domain/transactions/types';

export type AnalyticsPeriod =
  { readonly kind: 'month'; readonly monthKey: string } | { readonly kind: 'all' };

export interface AccountBalanceSnapshot {
  readonly accountId: Uuid;
  readonly currency: CurrencyCode;
  readonly kind: AccountKind;
  readonly includeInNetWorth: boolean;
  readonly archived: boolean;
  readonly nativeBalance: Money;
  readonly reportingBalance: Money;
}

export interface CategoryAnalyticsRow {
  readonly categoryId: Uuid;
  /** Net reporting amount (for expenses: grossExpense - refundOffset). */
  readonly netAmount: Money;
  /** Gross expense before refunds (0 for income categories). */
  readonly grossExpense: Money;
  /** Refund amount applied against this category (0 for income categories). */
  readonly refundOffset: Money;
  /** Count of active transactions contributing to this category in the period. */
  readonly transactionCount: number;
  /** Rounded integer share percentage in [0n..100n] (exact bigint arithmetic). */
  readonly sharePercent: bigint;
}

export interface MonthlyTrendPoint {
  readonly monthKey: string;
  readonly totalIncome: Money;
  readonly totalExpense: Money;
  readonly netCashFlow: Money;
  readonly excludedTransferCount: number;
}

export interface PreviousPeriodComparison {
  readonly previousMonthKey: string;
  readonly previousIncome: Money;
  readonly previousExpense: Money;
  readonly expenseDelta: Money;
  /** Signed whole-percent change in net spending vs previous month (null if previous expense <= 0). */
  readonly expenseDeltaPercent: bigint | null;
  readonly incomeDelta: Money;
  readonly hasPreviousData: boolean;
}

export interface CurrencyDistributionItem {
  readonly currency: CurrencyCode;
  readonly accountCount: number;
  readonly nativeTotal: Money;
  readonly reportingTotal: Money;
  readonly assetReporting: Money;
  readonly liabilityReporting: Money;
  /** Rounded integer share of total gross reporting exposure [0n..100n]. */
  readonly sharePercent: bigint;
}

export interface AccountDistributionItem {
  readonly accountId: Uuid;
  readonly currency: CurrencyCode;
  readonly kind: AccountKind;
  readonly accountClass: AccountClass;
  readonly nativeBalance: Money;
  readonly reportingBalance: Money;
  /** Rounded integer share of total gross reporting exposure [0n..100n]. */
  readonly sharePercent: bigint;
}

export interface PeriodAnalytics {
  readonly period: AnalyticsPeriod;
  readonly reportingCurrency: CurrencyCode;
  readonly cashFlow: CashFlowSummary;
  /** Sum of active expense lines before refunds. */
  readonly grossExpense: Money;
  /** Sum of active refund lines reducing net spending. */
  readonly totalRefunds: Money;
  /** Signed whole-percent savings rate ((income - expense) / income * 100), null when income <= 0. */
  readonly savingsRatePercent: bigint | null;
  /** Count of active income, expense, and refund transactions in the selected period. */
  readonly activeCashFlowTxCount: number;
  /** Sum of transfer_out reporting amounts excluded from cash flow (informational only). */
  readonly excludedTransferVolume: Money;
  readonly previousComparison: PreviousPeriodComparison | null;
  readonly monthlyTrend: readonly MonthlyTrendPoint[];
  readonly expenseCategories: readonly CategoryAnalyticsRow[];
  readonly incomeCategories: readonly CategoryAnalyticsRow[];
  readonly currencyDistribution: readonly CurrencyDistributionItem[];
  readonly accountDistribution: readonly AccountDistributionItem[];
}

export interface DerivePeriodAnalyticsInput {
  readonly transactions: readonly TransactionAggregate[];
  readonly accounts: readonly AccountBalanceSnapshot[];
  readonly reportingCurrency: CurrencyCode;
  readonly period: AnalyticsPeriod;
  readonly currentMonthKey: string;
  readonly trendMonths?: number;
}

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isValidMonthKey(monthKey: string): boolean {
  return MONTH_KEY_RE.test(monthKey);
}

/**
 * Pure calendar arithmetic shifting a `YYYY-MM` key by `deltaMonths` without JS Date or floats.
 */
export function shiftMonthKey(monthKey: string, deltaMonths: number): string {
  if (!isValidMonthKey(monthKey)) {
    throw new RangeError(`Invalid month key: ${monthKey}`);
  }
  const year = BigInt(monthKey.slice(0, 4));
  const monthZeroBased = BigInt(monthKey.slice(5, 7)) - 1n;
  const shifted = year * 12n + monthZeroBased + BigInt(deltaMonths);

  let targetYear = shifted / 12n;
  let targetMonthZeroBased = shifted % 12n;
  if (targetMonthZeroBased < 0n) {
    targetMonthZeroBased += 12n;
    targetYear -= 1n;
  }

  const yearStr = targetYear.toString().padStart(4, '0');
  const monthStr = (targetMonthZeroBased + 1n).toString().padStart(2, '0');
  return `${yearStr}-${monthStr}`;
}

/**
 * Returns `count` chronological `YYYY-MM` keys ending at `anchorMonthKey`.
 */
export function deriveTrailingMonthKeys(anchorMonthKey: string, count = 6): readonly string[] {
  const safeCount = count < 1 ? 1 : count;
  const keys: string[] = [];
  for (let offset = safeCount - 1; offset >= 0; offset -= 1) {
    keys.push(shiftMonthKey(anchorMonthKey, -offset));
  }
  return Object.freeze(keys);
}

/**
 * Returns unique `YYYY-MM` keys descending across active cash-flow/transfer transactions,
 * always including `currentMonthKey`.
 */
export function deriveSelectableMonthKeys(
  transactions: readonly TransactionAggregate[],
  currentMonthKey: string,
): readonly string[] {
  const keys = new Set<string>();
  if (isValidMonthKey(currentMonthKey)) {
    keys.add(currentMonthKey);
  }
  for (const tx of transactions) {
    if (!isTransactionActive(tx)) {
      continue;
    }
    if (tx.type === 'opening_balance' || tx.type === 'adjustment') {
      continue;
    }
    const key = tx.localDate.slice(0, 7);
    if (isValidMonthKey(key)) {
      keys.add(key);
    }
  }
  return Object.freeze([...keys].sort((a, b) => b.localeCompare(a)));
}

/**
 * Computes rounded half-up non-negative percentage in exact bigint arithmetic.
 */
export function computeBigIntSharePercent(partMinor: bigint, totalMinor: bigint): bigint {
  if (partMinor <= 0n || totalMinor <= 0n) {
    return 0n;
  }
  return (partMinor * 100n + totalMinor / 2n) / totalMinor;
}

/**
 * Computes signed rounded half-up percentage in exact bigint arithmetic.
 */
export function computeSignedBigIntPercent(
  numeratorMinor: bigint,
  denominatorMinor: bigint,
): bigint | null {
  if (denominatorMinor <= 0n) {
    return null;
  }
  const sign = numeratorMinor < 0n ? -1n : 1n;
  const absNum = absBigInt(numeratorMinor);
  return sign * ((absNum * 100n + denominatorMinor / 2n) / denominatorMinor);
}

function filterTransactionsForMonth(
  transactions: readonly TransactionAggregate[],
  monthKey: string,
): TransactionAggregate[] {
  return transactions.filter((tx) => tx.localDate.startsWith(monthKey));
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  return b > a ? 1 : b < a ? -1 : 0;
}

export function derivePeriodAnalytics(input: DerivePeriodAnalyticsInput): PeriodAnalytics {
  const { transactions, accounts, reportingCurrency, period, currentMonthKey } = input;
  const trendMonths = input.trendMonths ?? 6;

  const periodTransactions =
    period.kind === 'month'
      ? filterTransactionsForMonth(transactions, period.monthKey)
      : transactions;

  const cashFlow = deriveCashFlowSummary(periodTransactions, reportingCurrency);

  let grossExpenseMinor = 0n;
  let totalRefundsMinor = 0n;
  let activeCashFlowTxCount = 0;
  let excludedTransferVolumeMinor = 0n;

  const expenseGrossByCat = new Map<Uuid, bigint>();
  const expenseRefundByCat = new Map<Uuid, bigint>();
  const expenseTxIdsByCat = new Map<Uuid, Set<Uuid>>();
  const incomeTxIdsByCat = new Map<Uuid, Set<Uuid>>();

  for (const tx of periodTransactions) {
    if (!isTransactionActive(tx)) {
      continue;
    }

    if (tx.type === 'transfer') {
      for (const line of tx.lines) {
        if (line.reportingCurrency !== reportingCurrency) {
          throw new CurrencyMismatchError(reportingCurrency, line.reportingCurrency);
        }
        if (line.role === 'transfer_out') {
          excludedTransferVolumeMinor += absBigInt(line.reportingAmountMinor);
        }
      }
      continue;
    }

    if (tx.type === 'opening_balance' || tx.type === 'adjustment') {
      continue;
    }

    activeCashFlowTxCount += 1;

    for (const line of tx.lines) {
      if (line.reportingCurrency !== reportingCurrency) {
        throw new CurrencyMismatchError(reportingCurrency, line.reportingCurrency);
      }

      if (tx.type === 'expense') {
        const spent = absBigInt(line.reportingAmountMinor);
        grossExpenseMinor += spent;
        if (line.categoryId !== null) {
          expenseGrossByCat.set(
            line.categoryId,
            (expenseGrossByCat.get(line.categoryId) ?? 0n) + spent,
          );
          let set = expenseTxIdsByCat.get(line.categoryId);
          if (!set) {
            set = new Set<Uuid>();
            expenseTxIdsByCat.set(line.categoryId, set);
          }
          set.add(tx.id);
        }
      } else if (tx.type === 'refund') {
        totalRefundsMinor += line.reportingAmountMinor;
        if (line.categoryId !== null) {
          expenseRefundByCat.set(
            line.categoryId,
            (expenseRefundByCat.get(line.categoryId) ?? 0n) + line.reportingAmountMinor,
          );
          let set = expenseTxIdsByCat.get(line.categoryId);
          if (!set) {
            set = new Set<Uuid>();
            expenseTxIdsByCat.set(line.categoryId, set);
          }
          set.add(tx.id);
        }
      } else if (tx.type === 'income') {
        if (line.categoryId !== null) {
          let set = incomeTxIdsByCat.get(line.categoryId);
          if (!set) {
            set = new Set<Uuid>();
            incomeTxIdsByCat.set(line.categoryId, set);
          }
          set.add(tx.id);
        }
      }
    }
  }

  // Positive net spending categories (refunds reduce their category's net spend).
  let positiveExpenseCatSumMinor = 0n;
  const rawExpenseRows: {
    categoryId: Uuid;
    netMinor: bigint;
    grossMinor: bigint;
    refundMinor: bigint;
    transactionCount: number;
  }[] = [];

  for (const [categoryId, netMoney] of cashFlow.expenseByCategory.entries()) {
    if (netMoney.amountMinor <= 0n) {
      continue;
    }
    positiveExpenseCatSumMinor += netMoney.amountMinor;
    rawExpenseRows.push({
      categoryId,
      netMinor: netMoney.amountMinor,
      grossMinor: expenseGrossByCat.get(categoryId) ?? netMoney.amountMinor,
      refundMinor: expenseRefundByCat.get(categoryId) ?? 0n,
      transactionCount: expenseTxIdsByCat.get(categoryId)?.size ?? 0,
    });
  }

  rawExpenseRows.sort((a, b) => compareBigIntDesc(a.netMinor, b.netMinor));

  const expenseCategories: CategoryAnalyticsRow[] = rawExpenseRows.map((row) =>
    Object.freeze({
      categoryId: row.categoryId,
      netAmount: createMoney(row.netMinor, reportingCurrency),
      grossExpense: createMoney(row.grossMinor, reportingCurrency),
      refundOffset: createMoney(row.refundMinor, reportingCurrency),
      transactionCount: row.transactionCount,
      sharePercent: computeBigIntSharePercent(row.netMinor, positiveExpenseCatSumMinor),
    }),
  );

  // Income categories
  const totalIncomeMinor = cashFlow.totalIncome.amountMinor;
  const rawIncomeRows: {
    categoryId: Uuid;
    netMinor: bigint;
    transactionCount: number;
  }[] = [];

  for (const [categoryId, amount] of cashFlow.incomeByCategory.entries()) {
    if (amount.amountMinor <= 0n) {
      continue;
    }
    rawIncomeRows.push({
      categoryId,
      netMinor: amount.amountMinor,
      transactionCount: incomeTxIdsByCat.get(categoryId)?.size ?? 0,
    });
  }

  rawIncomeRows.sort((a, b) => compareBigIntDesc(a.netMinor, b.netMinor));

  const incomeCategories: CategoryAnalyticsRow[] = rawIncomeRows.map((row) =>
    Object.freeze({
      categoryId: row.categoryId,
      netAmount: createMoney(row.netMinor, reportingCurrency),
      grossExpense: createMoney(0n, reportingCurrency),
      refundOffset: createMoney(0n, reportingCurrency),
      transactionCount: row.transactionCount,
      sharePercent: computeBigIntSharePercent(row.netMinor, totalIncomeMinor),
    }),
  );

  // Previous month comparison
  let previousComparison: PreviousPeriodComparison | null = null;
  if (period.kind === 'month') {
    const previousMonthKey = shiftMonthKey(period.monthKey, -1);
    const prevSummary = deriveCashFlowSummary(
      filterTransactionsForMonth(transactions, previousMonthKey),
      reportingCurrency,
    );
    const expenseDeltaMinor =
      cashFlow.totalExpense.amountMinor - prevSummary.totalExpense.amountMinor;
    const incomeDeltaMinor = cashFlow.totalIncome.amountMinor - prevSummary.totalIncome.amountMinor;
    const hasPreviousData =
      prevSummary.totalIncome.amountMinor !== 0n || prevSummary.totalExpense.amountMinor !== 0n;

    previousComparison = Object.freeze({
      previousMonthKey,
      previousIncome: prevSummary.totalIncome,
      previousExpense: prevSummary.totalExpense,
      expenseDelta: createMoney(expenseDeltaMinor, reportingCurrency),
      expenseDeltaPercent: computeSignedBigIntPercent(
        expenseDeltaMinor,
        prevSummary.totalExpense.amountMinor,
      ),
      incomeDelta: createMoney(incomeDeltaMinor, reportingCurrency),
      hasPreviousData,
    });
  }

  // Monthly cash flow trend series
  const anchorMonthKey = period.kind === 'month' ? period.monthKey : currentMonthKey;
  const trendKeys = deriveTrailingMonthKeys(anchorMonthKey, trendMonths);
  const monthlyTrend: MonthlyTrendPoint[] = trendKeys.map((monthKey) => {
    const summary = deriveCashFlowSummary(
      filterTransactionsForMonth(transactions, monthKey),
      reportingCurrency,
    );
    return Object.freeze({
      monthKey,
      totalIncome: summary.totalIncome,
      totalExpense: summary.totalExpense,
      netCashFlow: summary.netCashFlow,
      excludedTransferCount: summary.excludedTransferCount,
    });
  });

  // Currency & account distribution (active net-worth accounts only; exact preserved reporting balances)
  const activeNetWorthAccounts = accounts.filter((a) => !a.archived && a.includeInNetWorth);

  let grossExposureMinor = 0n;
  for (const acc of activeNetWorthAccounts) {
    if (acc.reportingBalance.currency !== reportingCurrency) {
      throw new CurrencyMismatchError(reportingCurrency, acc.reportingBalance.currency);
    }
    grossExposureMinor += absBigInt(acc.reportingBalance.amountMinor);
  }

  const byCurrency = new Map<
    CurrencyCode,
    {
      accountCount: number;
      nativeMinor: bigint;
      reportingMinor: bigint;
      assetReportingMinor: bigint;
      liabilityReportingMinor: bigint;
    }
  >();

  for (const acc of activeNetWorthAccounts) {
    const existing = byCurrency.get(acc.currency) ?? {
      accountCount: 0,
      nativeMinor: 0n,
      reportingMinor: 0n,
      assetReportingMinor: 0n,
      liabilityReportingMinor: 0n,
    };
    const repMinor = acc.reportingBalance.amountMinor;
    const accClass = deriveAccountClass(acc.kind);
    existing.accountCount += 1;
    existing.nativeMinor += acc.nativeBalance.amountMinor;
    existing.reportingMinor += repMinor;
    if (accClass === 'liability') {
      if (repMinor < 0n) {
        existing.liabilityReportingMinor += -repMinor;
      } else {
        existing.assetReportingMinor += repMinor;
      }
    } else if (repMinor >= 0n) {
      existing.assetReportingMinor += repMinor;
    } else {
      existing.liabilityReportingMinor += -repMinor;
    }
    byCurrency.set(acc.currency, existing);
  }

  let currencyExposureTotalMinor = 0n;
  for (const bucket of byCurrency.values()) {
    currencyExposureTotalMinor += absBigInt(bucket.reportingMinor);
  }

  const currencyDistribution: CurrencyDistributionItem[] = [...byCurrency.entries()]
    .map(([currency, bucket]) =>
      Object.freeze({
        currency,
        accountCount: bucket.accountCount,
        nativeTotal: createMoney(bucket.nativeMinor, currency),
        reportingTotal: createMoney(bucket.reportingMinor, reportingCurrency),
        assetReporting: createMoney(bucket.assetReportingMinor, reportingCurrency),
        liabilityReporting: createMoney(bucket.liabilityReportingMinor, reportingCurrency),
        sharePercent: computeBigIntSharePercent(
          absBigInt(bucket.reportingMinor),
          currencyExposureTotalMinor,
        ),
      }),
    )
    .sort((a, b) =>
      compareBigIntDesc(
        absBigInt(a.reportingTotal.amountMinor),
        absBigInt(b.reportingTotal.amountMinor),
      ),
    );

  const accountDistribution: AccountDistributionItem[] = activeNetWorthAccounts
    .map((acc) =>
      Object.freeze({
        accountId: acc.accountId,
        currency: acc.currency,
        kind: acc.kind,
        accountClass: deriveAccountClass(acc.kind),
        nativeBalance: acc.nativeBalance,
        reportingBalance: acc.reportingBalance,
        sharePercent: computeBigIntSharePercent(
          absBigInt(acc.reportingBalance.amountMinor),
          grossExposureMinor,
        ),
      }),
    )
    .sort((a, b) =>
      compareBigIntDesc(
        absBigInt(a.reportingBalance.amountMinor),
        absBigInt(b.reportingBalance.amountMinor),
      ),
    );

  const savingsRatePercent = computeSignedBigIntPercent(
    cashFlow.netCashFlow.amountMinor,
    cashFlow.totalIncome.amountMinor,
  );

  return Object.freeze({
    period,
    reportingCurrency,
    cashFlow,
    grossExpense: createMoney(grossExpenseMinor, reportingCurrency),
    totalRefunds: createMoney(totalRefundsMinor, reportingCurrency),
    savingsRatePercent,
    activeCashFlowTxCount,
    excludedTransferVolume: createMoney(excludedTransferVolumeMinor, reportingCurrency),
    previousComparison,
    monthlyTrend: Object.freeze(monthlyTrend),
    expenseCategories: Object.freeze(expenseCategories),
    incomeCategories: Object.freeze(incomeCategories),
    currencyDistribution: Object.freeze(currencyDistribution),
    accountDistribution: Object.freeze(accountDistribution),
  });
}
