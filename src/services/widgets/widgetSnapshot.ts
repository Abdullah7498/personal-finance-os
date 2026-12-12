/**
 * Minimal, privacy-respecting display snapshot builder for Home-Screen Widgets (ADR-0006, ADR-0010).
 *
 * Security invariants:
 *  - Never exports SQLCipher database paths, keys, transaction details, or raw account lists.
 *  - When `privacyHidden` is true, zero monetary figures appear anywhere in the serialized JSON;
 *    every monetary field is replaced with the mask glyph `••••••`.
 *  - All formatting uses exact M2 `bigint` minor units via `formatMoney` (zero JS floats).
 */
import type { CurrencyCode } from '@/core/currency';
import { absBigInt, createMoney, formatMoney, zeroMoney, type Money } from '@/core/money';
import type { MonthlyBudgetSummary } from '@/domain/planning';

export const WIDGET_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const WIDGET_PRIVACY_MASK = '••••••';

export interface WidgetDisplaySnapshot {
  readonly schemaVersion: 1;
  readonly ledgerName: string;
  readonly monthLabel: string;
  readonly balanceText: string;
  readonly moneyInText: string;
  readonly moneyOutText: string;
  readonly budgetBadgeText: string | null;
  readonly budgetOverLimit: boolean;
  readonly privacyHidden: boolean;
  readonly isEmpty: boolean;
  readonly updatedAtIso: string;
}

export interface BuildWidgetSnapshotInput {
  readonly ledgerName: string;
  readonly currentMonthKey: string;
  readonly netWorth: Money;
  readonly monthMoneyIn: Money;
  readonly monthMoneyOut: Money;
  readonly budgetSummary: MonthlyBudgetSummary | null;
  readonly privacyHidden: boolean;
  readonly isEmpty: boolean;
  readonly updatedAtIso?: string;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function formatWidgetMonthName(monthKey: string): string {
  const parts = monthKey.split('-');
  const monthIdx = parseInt(parts[1] ?? '1', 10) - 1;
  return MONTH_NAMES[monthIdx] ?? 'This month';
}

/**
 * Builds the minimal, pre-formatted JSON snapshot pushed to OS Home-Screen Widgets.
 */
export function buildWidgetDisplaySnapshot(input: BuildWidgetSnapshotInput): WidgetDisplaySnapshot {
  const safeLedgerName = input.ledgerName.trim().slice(0, 40) || 'Personal';
  const monthLabel = formatWidgetMonthName(input.currentMonthKey);
  const updatedAtIso = input.updatedAtIso ?? new Date().toISOString();

  if (input.privacyHidden) {
    return Object.freeze({
      schemaVersion: WIDGET_SNAPSHOT_SCHEMA_VERSION,
      ledgerName: safeLedgerName,
      monthLabel,
      balanceText: WIDGET_PRIVACY_MASK,
      moneyInText: WIDGET_PRIVACY_MASK,
      moneyOutText: WIDGET_PRIVACY_MASK,
      budgetBadgeText:
        input.budgetSummary && input.budgetSummary.overallLimit !== null ? 'Budget hidden' : null,
      budgetOverLimit: false,
      privacyHidden: true,
      isEmpty: input.isEmpty,
      updatedAtIso,
    });
  }

  const balanceText = formatMoney(input.netWorth);
  const moneyInText = formatMoney(input.monthMoneyIn, {
    showPlusSign: input.monthMoneyIn.amountMinor > 0n,
  });
  const moneyOutText =
    input.monthMoneyOut.amountMinor > 0n
      ? formatMoney(
          createMoney(-absBigInt(input.monthMoneyOut.amountMinor), input.monthMoneyOut.currency),
        )
      : formatMoney(zeroMoney(input.monthMoneyOut.currency));

  let budgetBadgeText: string | null = null;
  let budgetOverLimit = false;
  if (input.budgetSummary && input.budgetSummary.overallRemaining !== null) {
    const rem = input.budgetSummary.overallRemaining;
    if (rem.amountMinor < 0n) {
      budgetOverLimit = true;
      const overMoney = createMoney(absBigInt(rem.amountMinor), rem.currency);
      budgetBadgeText = `${formatMoney(overMoney)} over budget`;
    } else {
      budgetBadgeText = `${formatMoney(rem)} left`;
    }
  }

  return Object.freeze({
    schemaVersion: WIDGET_SNAPSHOT_SCHEMA_VERSION,
    ledgerName: safeLedgerName,
    monthLabel,
    balanceText,
    moneyInText,
    moneyOutText,
    budgetBadgeText,
    budgetOverLimit,
    privacyHidden: false,
    isEmpty: input.isEmpty,
    updatedAtIso,
  });
}

/**
 * Produces a clean zero/empty display snapshot used after a local ledger reset or wipe.
 */
export function buildEmptyWidgetDisplaySnapshot(
  reportingCurrency: CurrencyCode,
  currentMonthKey: string,
  ledgerName = 'Personal',
): WidgetDisplaySnapshot {
  const zero = zeroMoney(reportingCurrency);
  return buildWidgetDisplaySnapshot({
    ledgerName,
    currentMonthKey,
    netWorth: zero,
    monthMoneyIn: zero,
    monthMoneyOut: zero,
    budgetSummary: null,
    privacyHidden: false,
    isEmpty: true,
  });
}
