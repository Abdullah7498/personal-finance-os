/**
 * Derived account balances and reporting cash-flow analytics (ADR-0011, ADR-0014).
 *
 * Key financial invariants:
 *  - Balances are ALWAYS derived from opening_balance + sum of active lines (never stored mutable).
 *  - Void and soft-deleted transactions are excluded from both balances and analytics.
 *  - Transfers affect source/destination account balances, NEVER income or expense totals.
 *  - Opening balances and reconciliation adjustments affect balances, NEVER income or expenses.
 *  - Refunds reduce net expense in their expense category rather than inflating income.
 *  - Historical line reportingAmountMinor snapshots are used verbatim (never silently recalculated).
 */
import type { CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { absBigInt, createMoney, CurrencyMismatchError, type Money } from '@/core/money';
import type { AccountRef, TransactionAggregate } from '@/domain/transactions/types';

export interface DerivedAccountBalance {
  readonly accountId: Uuid;
  readonly currency: CurrencyCode;
  /** Balance across all active (cleared + pending) transactions. */
  readonly totalBalance: Money;
  /** Balance across cleared transactions only. */
  readonly clearedBalance: Money;
  /** Net pending delta (totalBalance - clearedBalance). */
  readonly pendingDelta: Money;
}

export interface CashFlowSummary {
  readonly reportingCurrency: CurrencyCode;
  /** Strictly positive sum of active income lines. */
  readonly totalIncome: Money;
  /** Net spending across active expense lines minus active refund lines (positive = net outflow). */
  readonly totalExpense: Money;
  /** totalIncome - totalExpense. */
  readonly netCashFlow: Money;
  /** Net spending per expense category ID (expenses minus refunds). */
  readonly expenseByCategory: ReadonlyMap<Uuid, Money>;
  /** Total income per income category ID. */
  readonly incomeByCategory: ReadonlyMap<Uuid, Money>;
  /** Count of active transfers excluded from income/expense. */
  readonly excludedTransferCount: number;
}

export interface CreditCardSummary {
  /** Raw signed ledger balance (negative when debt is owed, positive if overpaid). */
  readonly balance: Money;
  /** Strictly non-negative amount currently owed on the card. */
  readonly amountOwed: Money;
  /** Strictly non-negative overpayment / credit balance when balance > 0. */
  readonly creditBalance: Money;
  readonly creditLimit: Money | null;
  /** Remaining available credit (creditLimit + balance); may be negative if over limit. */
  readonly availableCredit: Money | null;
  /** Whole-percent utilization (0..N) computed in exact bigint math (null if no positive limit). */
  readonly utilizationPercent: bigint | null;
  readonly isOverLimit: boolean;
}

/**
 * Derives exact bigint credit card liability metrics from a signed account balance
 * and optional credit limit (ADR-0010, zero floating-point arithmetic).
 */
export function deriveCreditCardSummary(
  balance: Money,
  creditLimitMinor: bigint | null,
): CreditCardSummary {
  const amountOwedMinor = balance.amountMinor < 0n ? -balance.amountMinor : 0n;
  const creditBalanceMinor = balance.amountMinor > 0n ? balance.amountMinor : 0n;
  const creditLimit =
    creditLimitMinor !== null ? createMoney(creditLimitMinor, balance.currency) : null;
  const availableCredit =
    creditLimitMinor !== null
      ? createMoney(creditLimitMinor + balance.amountMinor, balance.currency)
      : null;
  const utilizationPercent =
    creditLimitMinor !== null && creditLimitMinor > 0n
      ? (amountOwedMinor * 100n) / creditLimitMinor
      : null;
  const isOverLimit = creditLimitMinor !== null && amountOwedMinor > creditLimitMinor;

  return Object.freeze({
    balance,
    amountOwed: createMoney(amountOwedMinor, balance.currency),
    creditBalance: createMoney(creditBalanceMinor, balance.currency),
    creditLimit,
    availableCredit,
    utilizationPercent,
    isOverLimit,
  });
}

export function isTransactionActive(tx: TransactionAggregate): boolean {
  return tx.status !== 'void' && tx.deletedAt === null;
}

/**
 * Derives per-account balances in each account's native currency.
 * Transfers, income, expenses, refunds, adjustments, and opening balances all post to balances.
 */
export function deriveAccountBalances(
  accounts: readonly AccountRef[],
  transactions: readonly TransactionAggregate[],
): ReadonlyMap<Uuid, DerivedAccountBalance> {
  const totals = new Map<Uuid, { currency: CurrencyCode; total: bigint; cleared: bigint }>();

  for (const account of accounts) {
    totals.set(account.id, { currency: account.currency, total: 0n, cleared: 0n });
  }

  for (const tx of transactions) {
    if (!isTransactionActive(tx)) {
      continue;
    }

    for (const line of tx.lines) {
      const acc = totals.get(line.accountId);
      if (!acc) {
        continue;
      }
      if (line.currency !== acc.currency) {
        throw new CurrencyMismatchError(acc.currency, line.currency);
      }
      acc.total += line.amountMinor;
      if (tx.status === 'cleared') {
        acc.cleared += line.amountMinor;
      }
    }
  }

  const result = new Map<Uuid, DerivedAccountBalance>();
  for (const [accountId, acc] of totals.entries()) {
    result.set(
      accountId,
      Object.freeze({
        accountId,
        currency: acc.currency,
        totalBalance: createMoney(acc.total, acc.currency),
        clearedBalance: createMoney(acc.cleared, acc.currency),
        pendingDelta: createMoney(acc.total - acc.cleared, acc.currency),
      }),
    );
  }

  return result;
}

/**
 * Computes income, expense, net cash flow, and per-category breakdowns in `reportingCurrency`
 * using each line's immutable `reportingAmountMinor` snapshot.
 *
 * Transfers, opening balances, and adjustments NEVER count as income or expenses.
 */
export function deriveCashFlowSummary(
  transactions: readonly TransactionAggregate[],
  reportingCurrency: CurrencyCode,
): CashFlowSummary {
  let incomeMinor = 0n;
  let expenseMinor = 0n;
  let excludedTransferCount = 0;

  const expenseCatTotals = new Map<Uuid, bigint>();
  const incomeCatTotals = new Map<Uuid, bigint>();

  for (const tx of transactions) {
    if (!isTransactionActive(tx)) {
      continue;
    }

    if (tx.type === 'transfer') {
      excludedTransferCount += 1;
      continue;
    }

    if (tx.type === 'opening_balance' || tx.type === 'adjustment') {
      continue;
    }

    for (const line of tx.lines) {
      if (line.reportingCurrency !== reportingCurrency) {
        throw new CurrencyMismatchError(reportingCurrency, line.reportingCurrency);
      }

      if (tx.type === 'income') {
        incomeMinor += line.reportingAmountMinor;
        if (line.categoryId !== null) {
          incomeCatTotals.set(
            line.categoryId,
            (incomeCatTotals.get(line.categoryId) ?? 0n) + line.reportingAmountMinor,
          );
        }
      } else if (tx.type === 'expense') {
        const spent = absBigInt(line.reportingAmountMinor);
        expenseMinor += spent;
        if (line.categoryId !== null) {
          expenseCatTotals.set(
            line.categoryId,
            (expenseCatTotals.get(line.categoryId) ?? 0n) + spent,
          );
        }
      } else if (tx.type === 'refund') {
        // Refunds reduce net spending in their expense category rather than inflating income.
        expenseMinor -= line.reportingAmountMinor;
        if (line.categoryId !== null) {
          expenseCatTotals.set(
            line.categoryId,
            (expenseCatTotals.get(line.categoryId) ?? 0n) - line.reportingAmountMinor,
          );
        }
      }
    }
  }

  const expenseByCategory = new Map<Uuid, Money>();
  for (const [catId, minor] of expenseCatTotals.entries()) {
    expenseByCategory.set(catId, createMoney(minor, reportingCurrency));
  }

  const incomeByCategory = new Map<Uuid, Money>();
  for (const [catId, minor] of incomeCatTotals.entries()) {
    incomeByCategory.set(catId, createMoney(minor, reportingCurrency));
  }

  return Object.freeze({
    reportingCurrency,
    totalIncome: createMoney(incomeMinor, reportingCurrency),
    totalExpense: createMoney(expenseMinor, reportingCurrency),
    netCashFlow: createMoney(incomeMinor - expenseMinor, reportingCurrency),
    expenseByCategory,
    incomeByCategory,
    excludedTransferCount,
  });
}
