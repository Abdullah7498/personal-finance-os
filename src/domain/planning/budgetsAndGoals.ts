/**
 * Pure bigint Monthly/Category Budget progress and Savings Goal tracking aggregations
 * (ADR-0010, ADR-0011, ADR-0014, docs/specs/data-model.md §5.6).
 *
 * Financial invariants guaranteed:
 *  - Zero floating-point arithmetic (all limits, spent totals, remaining amounts, and percentages
 *    are computed strictly in bigint minor units).
 *  - Budget spend reuses `deriveCashFlowSummary` as the single source of truth:
 *    internal transfers, opening balances, adjustments, voided, and deleted transactions are excluded,
 *    and refunds reduce net spend in their expense category.
 *  - Savings goals and goal contributions are completely isolated from consumption expenses and
 *    cash-flow analytics.
 */
import type { CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney, CurrencyMismatchError, type Money } from '@/core/money';
import {
  computeBigIntSharePercent,
  deriveCashFlowSummary,
  isValidMonthKey,
  type TransactionAggregate,
} from '@/domain/transactions';

export type BudgetHealthStatus = 'on_track' | 'warning' | 'over_budget';

export interface CategoryBudgetInput {
  readonly id: Uuid;
  readonly categoryId: Uuid;
  readonly amountMinor: bigint;
}

export interface BudgetPeriodOverrideInput {
  readonly budgetItemId: Uuid;
  readonly periodStart: string;
  readonly amountMinor: bigint;
}

export interface CategoryBudgetProgress {
  readonly budgetItemId: Uuid;
  readonly categoryId: Uuid;
  readonly limit: Money;
  /** Net spend in this category for the month (expenses minus refunds, clamped >= 0 for bar). */
  readonly spent: Money;
  /** Signed net spend before clamping (may be negative if refunds exceeded gross spend). */
  readonly signedNetSpent: Money;
  /** limit - spent (negative when over budget). */
  readonly remaining: Money;
  /** Strictly non-negative amount spent past limit (0 when within budget). */
  readonly overBudgetAmount: Money;
  /** Exact bigint percentage of limit consumed (may exceed 100n when overspent). */
  readonly usedPercent: bigint;
  readonly status: BudgetHealthStatus;
}

export interface UnbudgetedCategorySpend {
  readonly categoryId: Uuid;
  readonly spent: Money;
}

export interface MonthlyBudgetSummary {
  readonly monthKey: string;
  readonly reportingCurrency: CurrencyCode;
  readonly overallLimit: Money | null;
  readonly allocatedCategoryTotal: Money;
  /** Net monthly spending across all categories (from deriveCashFlowSummary, refunds subtracted, transfers excluded). */
  readonly totalSpent: Money;
  readonly overallRemaining: Money | null;
  readonly overallOverBudgetAmount: Money;
  readonly overallUsedPercent: bigint | null;
  readonly overallStatus: BudgetHealthStatus | null;
  readonly categories: readonly CategoryBudgetProgress[];
  readonly unbudgetedCategories: readonly UnbudgetedCategorySpend[];
  readonly totalUnbudgetedSpend: Money;
  readonly overBudgetCategoryCount: number;
  readonly warningCategoryCount: number;
  readonly excludedTransferCount: number;
  readonly hasAnyBudgetConfigured: boolean;
}

export interface DeriveMonthlyBudgetSummaryInput {
  readonly monthKey: string;
  readonly reportingCurrency: CurrencyCode;
  readonly overallLimitMinor: bigint | null;
  readonly warningThresholdPercent?: bigint;
  readonly items: readonly CategoryBudgetInput[];
  readonly overrides?: readonly BudgetPeriodOverrideInput[];
  readonly transactions: readonly TransactionAggregate[];
}

export interface SavingsGoalInput {
  readonly id: Uuid;
  readonly name: string;
  readonly targetAmountMinor: bigint;
  readonly currency: CurrencyCode;
  readonly targetDate: string | null;
  readonly tracking: 'contributions' | 'linked_account';
  readonly linkedAccountId: Uuid | null;
  readonly startingAmountMinor: bigint;
  readonly status: 'active' | 'paused' | 'achieved' | 'archived';
  readonly icon: string | null;
  readonly color: string | null;
  readonly notes: string | null;
}

export interface GoalContributionInput {
  readonly id: Uuid;
  readonly goalId: Uuid;
  readonly goalAmountMinor: bigint;
  readonly contributedOn: string;
  readonly note: string | null;
  readonly createdAt: number;
}

export interface SavingsGoalProgress {
  readonly goal: SavingsGoalInput;
  readonly savedAmount: Money;
  readonly targetAmount: Money;
  readonly remainingAmount: Money;
  readonly surplusAmount: Money;
  /** Exact bigint rounded percentage [0n..N], can exceed 100n if overfunded. */
  readonly progressPercent: bigint;
  readonly isAchieved: boolean;
  readonly contributionCount: number;
  readonly contributions: readonly GoalContributionInput[];
}

export interface GoalsCurrencyTotals {
  readonly currency: CurrencyCode;
  readonly savedTotal: Money;
  readonly targetTotal: Money;
  readonly remainingTotal: Money;
  readonly progressPercent: bigint;
  readonly goalCount: number;
}

export interface SavingsGoalsOverview {
  readonly goals: readonly SavingsGoalProgress[];
  readonly activeCount: number;
  readonly achievedCount: number;
  readonly totalsByCurrency: readonly GoalsCurrencyTotals[];
}

function classifyBudgetStatus(
  spentMinor: bigint,
  limitMinor: bigint,
  usedPercent: bigint,
  warningThresholdPercent: bigint,
): BudgetHealthStatus {
  if (spentMinor > limitMinor) {
    return 'over_budget';
  }
  if (usedPercent >= warningThresholdPercent || spentMinor === limitMinor) {
    return 'warning';
  }
  return 'on_track';
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  return b > a ? 1 : b < a ? -1 : 0;
}

/**
 * Computes exact bigint monthly overall and per-category budget progress for `monthKey` (`YYYY-MM`).
 */
export function deriveMonthlyBudgetSummary(
  input: DeriveMonthlyBudgetSummaryInput,
): MonthlyBudgetSummary {
  const { monthKey, reportingCurrency, overallLimitMinor, items, transactions } = input;
  if (!isValidMonthKey(monthKey)) {
    throw new RangeError(`Invalid monthKey for budget summary: ${monthKey}`);
  }
  const warningThreshold = input.warningThresholdPercent ?? 80n;
  const periodStart = `${monthKey}-01`;

  const monthTxs = transactions.filter((tx) => tx.localDate.startsWith(monthKey));
  const cashFlow = deriveCashFlowSummary(monthTxs, reportingCurrency);

  const overrideByItem = new Map<Uuid, bigint>();
  for (const ov of input.overrides ?? []) {
    if (ov.periodStart === periodStart) {
      overrideByItem.set(ov.budgetItemId, ov.amountMinor);
    }
  }

  let allocatedCategoryTotalMinor = 0n;
  let overBudgetCategoryCount = 0;
  let warningCategoryCount = 0;
  const budgetedCategoryIds = new Set<Uuid>();

  const categories: CategoryBudgetProgress[] = [];

  for (const item of items) {
    const effectiveLimitMinor = overrideByItem.get(item.id) ?? item.amountMinor;
    if (effectiveLimitMinor <= 0n) {
      continue;
    }
    budgetedCategoryIds.add(item.categoryId);
    allocatedCategoryTotalMinor += effectiveLimitMinor;

    const signedSpentMinor = cashFlow.expenseByCategory.get(item.categoryId)?.amountMinor ?? 0n;
    const spentMinor = signedSpentMinor > 0n ? signedSpentMinor : 0n;
    const remainingMinor = effectiveLimitMinor - spentMinor;
    const overBudgetMinor =
      spentMinor > effectiveLimitMinor ? spentMinor - effectiveLimitMinor : 0n;
    const usedPercent = computeBigIntSharePercent(spentMinor, effectiveLimitMinor);
    const status = classifyBudgetStatus(
      spentMinor,
      effectiveLimitMinor,
      usedPercent,
      warningThreshold,
    );

    if (status === 'over_budget') {
      overBudgetCategoryCount += 1;
    } else if (status === 'warning') {
      warningCategoryCount += 1;
    }

    categories.push(
      Object.freeze({
        budgetItemId: item.id,
        categoryId: item.categoryId,
        limit: createMoney(effectiveLimitMinor, reportingCurrency),
        spent: createMoney(spentMinor, reportingCurrency),
        signedNetSpent: createMoney(signedSpentMinor, reportingCurrency),
        remaining: createMoney(remainingMinor, reportingCurrency),
        overBudgetAmount: createMoney(overBudgetMinor, reportingCurrency),
        usedPercent,
        status,
      }),
    );
  }

  // Sort most urgent first: over_budget -> warning -> on_track, then highest usedPercent, then highest spent
  const statusRank = (s: BudgetHealthStatus): number =>
    s === 'over_budget' ? 0 : s === 'warning' ? 1 : 2;
  categories.sort((a, b) => {
    const rankDiff = statusRank(a.status) - statusRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    const pctDiff = compareBigIntDesc(a.usedPercent, b.usedPercent);
    if (pctDiff !== 0) return pctDiff;
    return compareBigIntDesc(a.spent.amountMinor, b.spent.amountMinor);
  });

  // Unbudgeted positive net spending categories
  const unbudgetedCategories: UnbudgetedCategorySpend[] = [];
  let totalUnbudgetedMinor = 0n;
  for (const [categoryId, amount] of cashFlow.expenseByCategory.entries()) {
    if (budgetedCategoryIds.has(categoryId) || amount.amountMinor <= 0n) {
      continue;
    }
    totalUnbudgetedMinor += amount.amountMinor;
    unbudgetedCategories.push(Object.freeze({ categoryId, spent: amount }));
  }
  unbudgetedCategories.sort((a, b) => compareBigIntDesc(a.spent.amountMinor, b.spent.amountMinor));

  const totalSpentMinor =
    cashFlow.totalExpense.amountMinor > 0n ? cashFlow.totalExpense.amountMinor : 0n;

  let overallLimit: Money | null = null;
  let overallRemaining: Money | null = null;
  let overallOverBudgetMinor = 0n;
  let overallUsedPercent: bigint | null = null;
  let overallStatus: BudgetHealthStatus | null = null;

  if (overallLimitMinor !== null && overallLimitMinor > 0n) {
    overallLimit = createMoney(overallLimitMinor, reportingCurrency);
    overallRemaining = createMoney(overallLimitMinor - totalSpentMinor, reportingCurrency);
    overallOverBudgetMinor =
      totalSpentMinor > overallLimitMinor ? totalSpentMinor - overallLimitMinor : 0n;
    overallUsedPercent = computeBigIntSharePercent(totalSpentMinor, overallLimitMinor);
    overallStatus = classifyBudgetStatus(
      totalSpentMinor,
      overallLimitMinor,
      overallUsedPercent,
      warningThreshold,
    );
  }

  return Object.freeze({
    monthKey,
    reportingCurrency,
    overallLimit,
    allocatedCategoryTotal: createMoney(allocatedCategoryTotalMinor, reportingCurrency),
    totalSpent: createMoney(totalSpentMinor, reportingCurrency),
    overallRemaining,
    overallOverBudgetAmount: createMoney(overallOverBudgetMinor, reportingCurrency),
    overallUsedPercent,
    overallStatus,
    categories: Object.freeze(categories),
    unbudgetedCategories: Object.freeze(unbudgetedCategories),
    totalUnbudgetedSpend: createMoney(totalUnbudgetedMinor, reportingCurrency),
    overBudgetCategoryCount,
    warningCategoryCount,
    excludedTransferCount: cashFlow.excludedTransferCount,
    hasAnyBudgetConfigured: overallLimit !== null || categories.length > 0,
  });
}

/**
 * Computes exact bigint progress for a single savings goal from its starting amount and
 * persisted contributions (or linked account balance when tracking = 'linked_account').
 */
export function deriveSavingsGoalProgress(
  goal: SavingsGoalInput,
  contributions: readonly GoalContributionInput[],
  linkedAccountBalances?: ReadonlyMap<Uuid, Money>,
): SavingsGoalProgress {
  const goalContributions = contributions
    .filter((c) => c.goalId === goal.id)
    .slice()
    .sort((a, b) => {
      const dateCmp = b.contributedOn.localeCompare(a.contributedOn);
      if (dateCmp !== 0) return dateCmp;
      return b.createdAt - a.createdAt;
    });

  let savedMinor = goal.startingAmountMinor;

  if (goal.tracking === 'linked_account' && goal.linkedAccountId !== null) {
    const linked = linkedAccountBalances?.get(goal.linkedAccountId);
    if (linked) {
      if (linked.currency !== goal.currency) {
        throw new CurrencyMismatchError(goal.currency, linked.currency);
      }
      savedMinor = linked.amountMinor > 0n ? linked.amountMinor : 0n;
    }
  } else {
    for (const c of goalContributions) {
      savedMinor += c.goalAmountMinor;
    }
  }

  if (savedMinor < 0n) {
    savedMinor = 0n;
  }

  const remainingMinor =
    goal.targetAmountMinor > savedMinor ? goal.targetAmountMinor - savedMinor : 0n;
  const surplusMinor =
    savedMinor > goal.targetAmountMinor ? savedMinor - goal.targetAmountMinor : 0n;
  const progressPercent = computeBigIntSharePercent(savedMinor, goal.targetAmountMinor);
  const isAchieved = savedMinor >= goal.targetAmountMinor || goal.status === 'achieved';

  return Object.freeze({
    goal,
    savedAmount: createMoney(savedMinor, goal.currency),
    targetAmount: createMoney(goal.targetAmountMinor, goal.currency),
    remainingAmount: createMoney(remainingMinor, goal.currency),
    surplusAmount: createMoney(surplusMinor, goal.currency),
    progressPercent,
    isAchieved,
    contributionCount: goalContributions.length,
    contributions: Object.freeze(goalContributions),
  });
}

/**
 * Computes the complete Savings Goals overview grouped cleanly by currency without float FX math.
 */
export function deriveSavingsGoalsOverview(
  goals: readonly SavingsGoalInput[],
  contributions: readonly GoalContributionInput[],
  linkedAccountBalances?: ReadonlyMap<Uuid, Money>,
): SavingsGoalsOverview {
  const progressList = goals
    .filter((g) => g.status !== 'archived')
    .map((g) => deriveSavingsGoalProgress(g, contributions, linkedAccountBalances));

  let activeCount = 0;
  let achievedCount = 0;
  const byCurrency = new Map<
    CurrencyCode,
    { savedMinor: bigint; targetMinor: bigint; goalCount: number }
  >();

  for (const item of progressList) {
    if (item.isAchieved) {
      achievedCount += 1;
    } else if (item.goal.status === 'active') {
      activeCount += 1;
    }
    const bucket = byCurrency.get(item.goal.currency) ?? {
      savedMinor: 0n,
      targetMinor: 0n,
      goalCount: 0,
    };
    bucket.savedMinor += item.savedAmount.amountMinor;
    bucket.targetMinor += item.targetAmount.amountMinor;
    bucket.goalCount += 1;
    byCurrency.set(item.goal.currency, bucket);
  }

  const totalsByCurrency: GoalsCurrencyTotals[] = [...byCurrency.entries()]
    .map(([currency, b]) => {
      const rem = b.targetMinor > b.savedMinor ? b.targetMinor - b.savedMinor : 0n;
      return Object.freeze({
        currency,
        savedTotal: createMoney(b.savedMinor, currency),
        targetTotal: createMoney(b.targetMinor, currency),
        remainingTotal: createMoney(rem, currency),
        progressPercent: computeBigIntSharePercent(b.savedMinor, b.targetMinor),
        goalCount: b.goalCount,
      });
    })
    .sort((a, b) => compareBigIntDesc(a.targetTotal.amountMinor, b.targetTotal.amountMinor));

  return Object.freeze({
    goals: Object.freeze(progressList),
    activeCount,
    achievedCount,
    totalsByCurrency: Object.freeze(totalsByCurrency),
  });
}
