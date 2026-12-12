import { createMoney } from '@/core/money';
import type { MonthlyBudgetSummary } from '@/domain/planning';
import {
  buildEmptyWidgetDisplaySnapshot,
  buildWidgetDisplaySnapshot,
  formatWidgetMonthName,
  WIDGET_PRIVACY_MASK,
  WIDGET_SNAPSHOT_SCHEMA_VERSION,
} from '@/services/widgets';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const widgetPlugin = require('../../plugins/withAndroidBalanceWidget') as {
  WIDGET_LAYOUT_XML: string;
  WIDGET_INFO_XML: string;
};

function makeBudgetSummary(limitMinor: bigint, spentMinor: bigint): MonthlyBudgetSummary {
  const remaining = limitMinor - spentMinor;
  const overAmount = remaining < 0n ? -remaining : 0n;
  return {
    monthKey: '2026-12',
    reportingCurrency: 'PKR',
    overallLimit: createMoney(limitMinor, 'PKR'),
    allocatedCategoryTotal: createMoney(limitMinor, 'PKR'),
    totalSpent: createMoney(spentMinor, 'PKR'),
    overallRemaining: createMoney(remaining, 'PKR'),
    overallOverBudgetAmount: createMoney(overAmount, 'PKR'),
    overallUsedPercent: (spentMinor * 100n) / limitMinor,
    overallStatus: remaining < 0n ? 'over_budget' : 'on_track',
    categories: [],
    unbudgetedCategories: [],
    totalUnbudgetedSpend: createMoney(0n, 'PKR'),
    overBudgetCategoryCount: 0,
    warningCategoryCount: 0,
    excludedTransferCount: 0,
    hasAnyBudgetConfigured: true,
  };
}

describe('Home-Screen Widget Snapshot Builder & Privacy Masking (ADR-0006)', () => {
  test('formats live balance, monthly cash flow, and remaining budget using exact bigint money helpers', () => {
    const snap = buildWidgetDisplaySnapshot({
      ledgerName: 'Personal',
      currentMonthKey: '2026-12',
      netWorth: createMoney(505_830_00n, 'PKR'),
      monthMoneyIn: createMoney(257_500_00n, 'PKR'),
      monthMoneyOut: createMoney(127_195_00n, 'PKR'),
      budgetSummary: makeBudgetSummary(140_000_00n, 127_195_00n),
      privacyHidden: false,
      isEmpty: false,
      updatedAtIso: '2026-12-12T10:30:00.000Z',
    });

    expect(snap.schemaVersion).toBe(WIDGET_SNAPSHOT_SCHEMA_VERSION);
    expect(snap.ledgerName).toBe('Personal');
    expect(snap.monthLabel).toBe('December');
    expect(snap.balanceText).toBe('Rs 505,830');
    expect(snap.moneyInText).toBe('+Rs 257,500');
    expect(snap.moneyOutText).toBe('\u2212Rs 127,195');
    expect(snap.budgetBadgeText).toBe('Rs 12,805 left');
    expect(snap.budgetOverLimit).toBe(false);
    expect(snap.privacyHidden).toBe(false);
    expect(snap.isEmpty).toBe(false);
  });

  test('flags overspent monthly budget cleanly without floating-point arithmetic', () => {
    const snap = buildWidgetDisplaySnapshot({
      ledgerName: 'Personal',
      currentMonthKey: '2026-12',
      netWorth: createMoney(90_000_00n, 'PKR'),
      monthMoneyIn: createMoney(100_000_00n, 'PKR'),
      monthMoneyOut: createMoney(154_200_00n, 'PKR'),
      budgetSummary: makeBudgetSummary(140_000_00n, 154_200_00n),
      privacyHidden: false,
      isEmpty: false,
    });

    expect(snap.budgetBadgeText).toBe('Rs 14,200 over budget');
    expect(snap.budgetOverLimit).toBe(true);
  });

  test('strictly redacts all monetary amounts from serialized JSON when privacy mode is enabled', () => {
    const snap = buildWidgetDisplaySnapshot({
      ledgerName: 'Personal',
      currentMonthKey: '2026-12',
      netWorth: createMoney(505_830_00n, 'PKR'),
      monthMoneyIn: createMoney(257_500_00n, 'PKR'),
      monthMoneyOut: createMoney(127_195_00n, 'PKR'),
      budgetSummary: makeBudgetSummary(140_000_00n, 127_195_00n),
      privacyHidden: true,
      isEmpty: false,
      updatedAtIso: '2026-12-12T10:30:00.000Z',
    });

    expect(snap.balanceText).toBe(WIDGET_PRIVACY_MASK);
    expect(snap.moneyInText).toBe(WIDGET_PRIVACY_MASK);
    expect(snap.moneyOutText).toBe(WIDGET_PRIVACY_MASK);
    expect(snap.budgetBadgeText).toBe('Budget hidden');
    expect(snap.budgetOverLimit).toBe(false);
    expect(snap.privacyHidden).toBe(true);

    // Zero raw financial digits may leak into SharedPreferences payload
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('505');
    expect(serialized).not.toContain('257');
    expect(serialized).not.toContain('127');
    expect(serialized).not.toContain('12,805');
  });

  test('builds clean zero/empty widget state for local ledger reset', () => {
    const empty = buildEmptyWidgetDisplaySnapshot('PKR', '2026-12', 'Personal');
    expect(empty.balanceText).toBe('Rs 0');
    expect(empty.moneyInText).toBe('Rs 0');
    expect(empty.moneyOutText).toBe('Rs 0');
    expect(empty.budgetBadgeText).toBeNull();
    expect(empty.isEmpty).toBe(true);
    expect(formatWidgetMonthName('2026-07')).toBe('July');
  });

  test('Android widget XML preserves AMOLED palette and home_screen provider configuration', () => {
    expect(widgetPlugin.WIDGET_LAYOUT_XML).toContain('widget_balance_value');
    expect(widgetPlugin.WIDGET_LAYOUT_XML).toContain('widget_btn_add');
    expect(widgetPlugin.WIDGET_LAYOUT_XML).toContain('widget_btn_scan');
    expect(widgetPlugin.WIDGET_LAYOUT_XML).toContain('#22C98B');
    expect(widgetPlugin.WIDGET_INFO_XML).toContain('android:widgetCategory="home_screen"');
  });
});
