import { useThemedStyles } from '@/ui/theme';
import { useRouter } from 'expo-router';
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Plus,
  RotateCcw,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { absBigInt, createMoney, formatMoneyParts } from '@/core/money';
import { deriveSnapshotAnalytics, deriveSnapshotMonthKeys } from '@/data/localRuntime';
import { shiftMonthKey, type AccountKind, type AnalyticsPeriod } from '@/domain/transactions';
import { MonthlyTrendChart } from '@/features/analytics/components/MonthlyTrendChart';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatAccountKindLabel,
  formatMoneyForDisplay,
  formatMonthHeading,
  formatMonthShortLabel,
  formatMonthYearLabel,
  resolveAccountIcon,
  resolveCategoryIcon,
  resolveChartColor,
} from '@/features/finance/formatters';
import { Button, Divider, MoneyText, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing } from '@/ui/tokens';

function CategoryBadgeIcon({
  iconKey,
  color,
}: {
  readonly iconKey: string | null | undefined;
  readonly color: string;
}) {
  const Icon = resolveCategoryIcon(iconKey);
  return React.createElement(Icon, { color, size: 17, strokeWidth: 1.8 });
}

function AccountBadgeIcon({ kind, color }: { readonly kind: AccountKind; readonly color: string }) {
  const Icon = resolveAccountIcon(kind);
  return React.createElement(Icon, { color, size: 17, strokeWidth: 1.8 });
}

function clampPercent(pct: bigint): number {
  if (pct <= 0n) return 0;
  if (pct >= 100n) return 100;
  return Number(pct);
}

export function AnalyticsScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const { status, errorMessage, snapshot, privacyHidden, togglePrivacy, retryOpen, loadDemoData } =
    useFinance();

  const [periodOverride, setPeriodOverride] = useState<AnalyticsPeriod | null>(null);
  const [categoryTab, setCategoryTab] = useState<'expense' | 'income'>('expense');

  const activePeriod: AnalyticsPeriod = useMemo(() => {
    if (periodOverride !== null) {
      return periodOverride;
    }
    if (snapshot) {
      return { kind: 'month', monthKey: snapshot.currentMonthKey };
    }
    return { kind: 'all' };
  }, [periodOverride, snapshot]);

  const selectableMonths = useMemo(
    () => (snapshot ? deriveSnapshotMonthKeys(snapshot) : []),
    [snapshot],
  );

  const analytics = useMemo(() => {
    if (!snapshot) return null;
    return deriveSnapshotAnalytics(snapshot, activePeriod, 6);
  }, [snapshot, activePeriod]);

  if (status === 'loading') {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Computing local analytics
        </Text>
      </SafeAreaView>
    );
  }

  if (status === 'error' || !snapshot || !analytics) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <Text variant="sectionTitle">Unable to load analytics</Text>
        <Text variant="subhead" tone="secondary" style={styles.centerSubtitle}>
          {errorMessage ?? 'The encrypted local database could not be unlocked.'}
        </Text>
        <Button label="Try again" variant="primary" onPress={retryOpen} />
      </SafeAreaView>
    );
  }

  const hasAnyLedgerData = snapshot.accounts.length > 0 || snapshot.transactions.length > 0;
  const latestMonthKey = selectableMonths[0] ?? snapshot.currentMonthKey;
  const selectedMonthKey = activePeriod.kind === 'month' ? activePeriod.monthKey : null;
  const canStepNext = selectedMonthKey !== null && selectedMonthKey < latestMonthKey;

  const netDisplay = formatMoneyForDisplay(analytics.cashFlow.netCashFlow);
  const incomeDisplay = formatMoneyForDisplay(analytics.cashFlow.totalIncome);
  const expenseDisplay = formatMoneyForDisplay(analytics.cashFlow.totalExpense);

  const grossExpenseFormatted = formatMoneyParts(analytics.grossExpense).formatted;
  const totalRefundsFormatted = formatMoneyParts(analytics.totalRefunds).formatted;
  const transferVolumeFormatted = formatMoneyParts(analytics.excludedTransferVolume).formatted;

  // Proportional Income vs Net Expense bar width (bigint ratio, zero float money math)
  const incomeMinor = analytics.cashFlow.totalIncome.amountMinor;
  const positiveExpenseMinor =
    analytics.cashFlow.totalExpense.amountMinor > 0n
      ? analytics.cashFlow.totalExpense.amountMinor
      : 0n;
  const maxFlowMinor = incomeMinor > positiveExpenseMinor ? incomeMinor : positiveExpenseMinor;
  const incomeBarWidth =
    maxFlowMinor > 0n && incomeMinor > 0n
      ? Math.max(4, Number((incomeMinor * 100n) / maxFlowMinor))
      : 0;
  const expenseBarWidth =
    maxFlowMinor > 0n && positiveExpenseMinor > 0n
      ? Math.max(4, Number((positiveExpenseMinor * 100n) / maxFlowMinor))
      : 0;

  const activeCategoryRows =
    categoryTab === 'expense' ? analytics.expenseCategories : analytics.incomeCategories;

  const openFilteredActivity = (opts: {
    readonly categoryId?: string;
    readonly type?: 'expense' | 'income' | 'transfer' | 'refund';
  }) => {
    const params: Record<string, string> = {};
    if (opts.categoryId) {
      params.categoryId = opts.categoryId;
    }
    if (opts.type) {
      params.type = opts.type;
    }
    if (selectedMonthKey) {
      params.monthKey = selectedMonthKey;
    }
    router.push({ pathname: '/(tabs)/activity', params });
  };

  const handleStepMonth = (delta: number) => {
    const baseKey = selectedMonthKey ?? snapshot.currentMonthKey;
    const nextKey = shiftMonthKey(baseKey, delta);
    if (delta > 0 && nextKey > latestMonthKey) {
      return;
    }
    setPeriodOverride({ kind: 'month', monthKey: nextKey });
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {/* Header */}
      <View style={styles.topBar}>
        <Text variant="screenTitle">Analytics</Text>
        <View style={styles.topActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={privacyHidden ? 'Show amounts' : 'Hide amounts'}
            onPress={togglePrivacy}
            style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
          >
            {privacyHidden ? (
              <EyeOff color={colors.text.secondary} size={20} strokeWidth={1.75} />
            ) : (
              <Eye color={colors.text.secondary} size={20} strokeWidth={1.75} />
            )}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add transaction"
            onPress={() =>
              router.push(snapshot.accounts.length > 0 ? '/transaction/new' : '/account/new')
            }
            style={({ pressed }) => [
              styles.addIconBtn,
              pressed ? styles.addIconBtnPressed : undefined,
            ]}
          >
            <Plus color={colors.text.onAccent} size={20} strokeWidth={2.25} />
          </Pressable>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {!hasAnyLedgerData ? (
          <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
            <Text variant="sectionTitle">No analytics yet</Text>
            <Text variant="subhead" tone="secondary">
              Add an account and a few transactions to see your cash flow and spending patterns.
            </Text>
            <View style={styles.emptyActions}>
              <Button
                label="Add first account"
                variant="primary"
                onPress={() => router.push('/account/new')}
                fullWidth
              />
              <Button
                label="Load sample data"
                variant="secondary"
                onPress={loadDemoData}
                fullWidth
              />
            </View>
          </Surface>
        ) : (
          <>
            {/* Period / Month Selector */}
            <View style={styles.periodSection}>
              <View style={styles.periodBar}>
                <View style={styles.monthStepper}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Previous month"
                    onPress={() => handleStepMonth(-1)}
                    style={({ pressed }) => [
                      styles.stepBtn,
                      pressed ? styles.stepBtnPressed : undefined,
                    ]}
                  >
                    <ChevronLeft color={colors.text.secondary} size={18} strokeWidth={2} />
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Select current month"
                    onPress={() =>
                      setPeriodOverride({
                        kind: 'month',
                        monthKey: selectedMonthKey ?? snapshot.currentMonthKey,
                      })
                    }
                    style={styles.monthLabelWrap}
                  >
                    <Text variant="bodyMedium">
                      {selectedMonthKey ? formatMonthYearLabel(selectedMonthKey) : 'All time'}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Next month"
                    disabled={!canStepNext}
                    onPress={() => handleStepMonth(1)}
                    style={({ pressed }) => [
                      styles.stepBtn,
                      !canStepNext ? styles.stepBtnDisabled : undefined,
                      pressed && canStepNext ? styles.stepBtnPressed : undefined,
                    ]}
                  >
                    <ChevronRight
                      color={canStepNext ? colors.text.secondary : colors.text.disabled}
                      size={18}
                      strokeWidth={2}
                    />
                  </Pressable>
                </View>

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: activePeriod.kind === 'all' }}
                  onPress={() =>
                    setPeriodOverride(
                      activePeriod.kind === 'all'
                        ? { kind: 'month', monthKey: snapshot.currentMonthKey }
                        : { kind: 'all' },
                    )
                  }
                  style={[
                    styles.allTimePill,
                    activePeriod.kind === 'all' ? styles.allTimePillActive : undefined,
                  ]}
                >
                  <Text
                    variant="caption"
                    tone={activePeriod.kind === 'all' ? 'accent' : 'secondary'}
                  >
                    All time
                  </Text>
                </Pressable>
              </View>

              {selectableMonths.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.monthChipRow}
                >
                  {selectableMonths.map((mk) => {
                    const active = selectedMonthKey === mk;
                    return (
                      <Pressable
                        key={mk}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setPeriodOverride({ kind: 'month', monthKey: mk })}
                        style={[styles.monthChip, active ? styles.monthChipActive : undefined]}
                      >
                        <Text variant="caption" tone={active ? 'accent' : 'secondary'}>
                          {formatMonthShortLabel(mk)} {mk.slice(0, 4)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>

            {/* Cash Flow Hero Card */}
            <Surface level="surface1" radius="md" padding={5} style={styles.heroCard}>
              <View style={styles.heroHeaderRow}>
                <Text variant="subhead" tone="secondary" style={styles.heroLabel}>
                  {selectedMonthKey
                    ? `${formatMonthHeading(selectedMonthKey)} net cash flow`
                    : 'All-time net cash flow'}
                </Text>

                {analytics.savingsRatePercent !== null ? (
                  <View
                    style={[
                      styles.rateBadge,
                      analytics.savingsRatePercent < 0n ? styles.rateBadgeNegative : undefined,
                    ]}
                  >
                    <Text
                      variant="caption"
                      tone={analytics.savingsRatePercent < 0n ? 'danger' : 'accent'}
                    >
                      {privacyHidden
                        ? '•••'
                        : analytics.savingsRatePercent >= 0n
                          ? `${analytics.savingsRatePercent.toString()}% saved`
                          : `${absBigInt(analytics.savingsRatePercent).toString()}% deficit`}
                    </Text>
                  </View>
                ) : null}
              </View>

              <MoneyText
                variant="balanceHero"
                kind={
                  netDisplay.isPositive ? 'income' : netDisplay.isNegative ? 'expense' : 'neutral'
                }
                currencyLabel={netDisplay.currencyLabel}
                majorFormatted={netDisplay.majorFormatted}
                minorFormatted={netDisplay.minorFormatted}
                privacyHidden={privacyHidden}
              />

              {analytics.previousComparison?.hasPreviousData &&
              analytics.previousComparison.expenseDeltaPercent !== null &&
              !privacyHidden ? (
                <Text variant="caption" tone="tertiary">
                  {analytics.previousComparison.expenseDelta.amountMinor > 0n
                    ? `Spending up ${analytics.previousComparison.expenseDeltaPercent.toString()}% vs ${formatMonthHeading(analytics.previousComparison.previousMonthKey)}`
                    : analytics.previousComparison.expenseDelta.amountMinor < 0n
                      ? `Spending down ${absBigInt(analytics.previousComparison.expenseDeltaPercent).toString()}% vs ${formatMonthHeading(analytics.previousComparison.previousMonthKey)}`
                      : `Spending unchanged vs ${formatMonthHeading(analytics.previousComparison.previousMonthKey)}`}
                </Text>
              ) : null}

              {analytics.activeCashFlowTxCount === 0 ? (
                <View style={styles.emptyPeriodBox}>
                  <Text variant="subhead" tone="secondary">
                    No income or spending logged in{' '}
                    {selectedMonthKey ? formatMonthYearLabel(selectedMonthKey) : 'this period'}.
                  </Text>
                  <View style={styles.emptyPeriodActions}>
                    {selectedMonthKey && selectedMonthKey !== snapshot.currentMonthKey ? (
                      <Button
                        label={`Back to ${formatMonthHeading(snapshot.currentMonthKey)}`}
                        variant="secondary"
                        onPress={() =>
                          setPeriodOverride({
                            kind: 'month',
                            monthKey: snapshot.currentMonthKey,
                          })
                        }
                      />
                    ) : null}
                    <Button
                      label="Add entry"
                      variant="primary"
                      onPress={() => router.push('/transaction/new')}
                    />
                  </View>
                </View>
              ) : (
                <>
                  {/* Income vs Net Spending Comparison */}
                  <View style={styles.flowGrid}>
                    <View style={styles.flowMetricCol}>
                      <Text variant="caption" tone="tertiary">
                        Money in
                      </Text>
                      <MoneyText
                        variant="amountRow"
                        kind={incomeDisplay.isPositive ? 'income' : 'neutral'}
                        currencyLabel={incomeDisplay.currencyLabel}
                        majorFormatted={incomeDisplay.majorFormatted}
                        minorFormatted={incomeDisplay.minorFormatted}
                        privacyHidden={privacyHidden}
                      />
                      <View style={styles.flowBarTrack}>
                        <View
                          style={[
                            styles.flowBarFill,
                            {
                              width: `${privacyHidden ? (incomeMinor > 0n ? 60 : 0) : incomeBarWidth}%`,
                              backgroundColor: colors.accent.action,
                            },
                          ]}
                        />
                      </View>
                    </View>

                    <View style={styles.flowMetricCol}>
                      <Text variant="caption" tone="tertiary">
                        Net spending
                      </Text>
                      <MoneyText
                        variant="amountRow"
                        kind={
                          expenseDisplay.isPositive
                            ? 'expense'
                            : expenseDisplay.isNegative
                              ? 'income'
                              : 'neutral'
                        }
                        currencyLabel={expenseDisplay.currencyLabel}
                        majorFormatted={expenseDisplay.majorFormatted}
                        minorFormatted={expenseDisplay.minorFormatted}
                        privacyHidden={privacyHidden}
                      />
                      <View style={styles.flowBarTrack}>
                        <View
                          style={[
                            styles.flowBarFill,
                            {
                              width: `${privacyHidden ? (positiveExpenseMinor > 0n ? 40 : 0) : expenseBarWidth}%`,
                              backgroundColor: colors.text.primary,
                              opacity: 0.85,
                            },
                          ]}
                        />
                      </View>
                    </View>
                  </View>

                  {/* Refunds & Excluded Transfers Callouts */}
                  {analytics.totalRefunds.amountMinor > 0n ? (
                    <View style={styles.integrityRow}>
                      <RotateCcw color={colors.accent.primary} size={14} strokeWidth={2} />
                      <Text variant="caption" tone="secondary" style={styles.integrityText}>
                        {privacyHidden
                          ? 'Refunds are offset directly against spending.'
                          : `Gross spend ${grossExpenseFormatted} minus ${totalRefundsFormatted} in refunds`}
                      </Text>
                    </View>
                  ) : null}
                </>
              )}

              {analytics.cashFlow.excludedTransferCount > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="View excluded transfers"
                  onPress={() => openFilteredActivity({ type: 'transfer' })}
                  style={({ pressed }) => [
                    styles.transferBanner,
                    pressed ? styles.transferBannerPressed : undefined,
                  ]}
                >
                  <View style={styles.transferBannerLeft}>
                    <ArrowLeftRight color={colors.semantic.transfer} size={15} strokeWidth={2} />
                    <View style={styles.transferBannerCopy}>
                      <Text variant="caption" style={styles.transferBannerTitle}>
                        {analytics.cashFlow.excludedTransferCount}{' '}
                        {analytics.cashFlow.excludedTransferCount === 1
                          ? 'internal transfer'
                          : 'internal transfers'}{' '}
                        excluded from cash flow
                      </Text>
                      {!privacyHidden ? (
                        <Text variant="caption" tone="tertiary">
                          {transferVolumeFormatted} moved between accounts
                        </Text>
                      ) : null}
                    </View>
                  </View>
                  <ChevronRight color={colors.semantic.transfer} size={16} strokeWidth={2} />
                </Pressable>
              ) : null}
            </Surface>

            {/* Six-Month Cash Flow Trend */}
            <View style={styles.section}>
              <View style={styles.sectionHeaderRow}>
                <Text variant="sectionTitle">Six-month trend</Text>
                <Text variant="caption" tone="tertiary">
                  Tap month to inspect
                </Text>
              </View>
              <Surface level="surface1" radius="md" padding={5}>
                <MonthlyTrendChart
                  points={analytics.monthlyTrend}
                  selectedMonthKey={selectedMonthKey}
                  privacyHidden={privacyHidden}
                  onSelectMonth={(mk) => setPeriodOverride({ kind: 'month', monthKey: mk })}
                />
              </Surface>
            </View>

            {/* Category Breakdown */}
            <View style={styles.section}>
              <View style={styles.sectionHeaderRow}>
                <Text variant="sectionTitle">By category</Text>
                <View style={styles.segmentWrap}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: categoryTab === 'expense' }}
                    onPress={() => setCategoryTab('expense')}
                    style={[
                      styles.segmentBtn,
                      categoryTab === 'expense' ? styles.segmentBtnActive : undefined,
                    ]}
                  >
                    <Text
                      variant="caption"
                      tone={categoryTab === 'expense' ? 'accent' : 'secondary'}
                    >
                      Spending
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: categoryTab === 'income' }}
                    onPress={() => setCategoryTab('income')}
                    style={[
                      styles.segmentBtn,
                      categoryTab === 'income' ? styles.segmentBtnActive : undefined,
                    ]}
                  >
                    <Text
                      variant="caption"
                      tone={categoryTab === 'income' ? 'accent' : 'secondary'}
                    >
                      Income
                    </Text>
                  </Pressable>
                </View>
              </View>

              <Surface level="surface1" radius="md" padding={5} style={styles.categoryCard}>
                {activeCategoryRows.length === 0 ? (
                  <Text variant="subhead" tone="tertiary">
                    No {categoryTab === 'expense' ? 'net spending' : 'income'} categories in this
                    period.
                  </Text>
                ) : (
                  <>
                    {/* Stacked composition bar */}
                    <View style={styles.stackedBarTrack}>
                      {activeCategoryRows.map((row) => {
                        const cat = snapshot.categoriesById.get(row.categoryId);
                        const barColor = resolveChartColor(cat?.color);
                        const flexWeight = Math.max(1, clampPercent(row.sharePercent));
                        return (
                          <View
                            key={row.categoryId}
                            style={[
                              styles.stackedSegment,
                              { flex: flexWeight, backgroundColor: barColor },
                            ]}
                          />
                        );
                      })}
                    </View>

                    {/* Detailed Category Rows */}
                    <View style={styles.categoryList}>
                      {activeCategoryRows.map((row, idx) => {
                        const cat = snapshot.categoriesById.get(row.categoryId);
                        const catColor = resolveChartColor(cat?.color);
                        const amountFormatted = formatMoneyParts(row.netAmount).formatted;
                        const refundFormatted =
                          row.refundOffset.amountMinor > 0n
                            ? formatMoneyParts(row.refundOffset).formatted
                            : null;
                        const sharePct = clampPercent(row.sharePercent);

                        return (
                          <React.Fragment key={row.categoryId}>
                            {idx > 0 ? <Divider /> : null}
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`${cat?.name ?? 'Category'}, ${amountFormatted}, ${sharePct}%`}
                              onPress={() =>
                                openFilteredActivity({
                                  categoryId: row.categoryId,
                                  type: categoryTab === 'income' ? 'income' : undefined,
                                })
                              }
                              style={({ pressed }) => [
                                styles.categoryRow,
                                pressed ? styles.rowPressed : undefined,
                              ]}
                            >
                              <View style={styles.categoryRowTop}>
                                <View style={styles.categoryLeft}>
                                  <View style={styles.categoryIconBox}>
                                    <CategoryBadgeIcon iconKey={cat?.icon} color={catColor} />
                                  </View>
                                  <View style={styles.categoryCopy}>
                                    <Text variant="bodyMedium" numberOfLines={1}>
                                      {cat?.name ?? 'Uncategorized'}
                                    </Text>
                                    <Text variant="caption" tone="tertiary" numberOfLines={1}>
                                      {row.transactionCount}{' '}
                                      {row.transactionCount === 1 ? 'entry' : 'entries'}
                                      {refundFormatted && !privacyHidden
                                        ? `  ${refundFormatted} refund offset`
                                        : ''}
                                    </Text>
                                  </View>
                                </View>

                                <View style={styles.categoryRight}>
                                  <Text variant="bodyMedium" style={styles.tabularText}>
                                    {privacyHidden ? '••••' : amountFormatted}
                                  </Text>
                                  <Text
                                    variant="caption"
                                    tone="tertiary"
                                    style={styles.tabularText}
                                  >
                                    {privacyHidden ? '••' : `${sharePct}%`}
                                  </Text>
                                </View>
                                <ChevronRight
                                  color={colors.text.tertiary}
                                  size={16}
                                  strokeWidth={1.75}
                                />
                              </View>

                              <View style={styles.catBarTrack}>
                                <View
                                  style={[
                                    styles.catBarFill,
                                    {
                                      width: `${Math.max(3, sharePct)}%`,
                                      backgroundColor: catColor,
                                    },
                                  ]}
                                />
                              </View>
                            </Pressable>
                          </React.Fragment>
                        );
                      })}
                    </View>
                  </>
                )}
              </Surface>
            </View>

            {/* Currency & Account Distribution */}
            {analytics.currencyDistribution.length > 0 ? (
              <View style={styles.section}>
                <View style={styles.sectionHeaderRow}>
                  <Text variant="sectionTitle">Currency & accounts</Text>
                  <Text variant="caption" tone="tertiary">
                    Reporting in {snapshot.ledger.reportingCurrency}
                  </Text>
                </View>

                <Surface level="surface1" radius="md" padding={5} style={styles.distCard}>
                  {/* Currency Exposure */}
                  <View style={styles.subGroup}>
                    <Text variant="caption" tone="tertiary">
                      Currency exposure
                    </Text>
                    {analytics.currencyDistribution.map((item) => {
                      const isReporting = item.currency === snapshot.ledger.reportingCurrency;
                      const nativeFmt = formatMoneyParts(item.nativeTotal).formatted;
                      const reportingFmt = formatMoneyParts(item.reportingTotal).formatted;
                      const sharePct = clampPercent(item.sharePercent);

                      return (
                        <View key={item.currency} style={styles.currencyItem}>
                          <View style={styles.currencyRowTop}>
                            <View style={styles.currencyLabelRow}>
                              <View style={styles.currencyBadge}>
                                <Text variant="caption" tone="accent">
                                  {item.currency}
                                </Text>
                              </View>
                              <View>
                                <Text variant="bodyMedium">
                                  {item.accountCount}{' '}
                                  {item.accountCount === 1 ? 'account' : 'accounts'}
                                </Text>
                                {!isReporting && !privacyHidden ? (
                                  <Text variant="caption" tone="tertiary">
                                    Native {nativeFmt}
                                  </Text>
                                ) : null}
                              </View>
                            </View>

                            <View style={styles.currencyAmounts}>
                              <Text variant="bodyMedium" style={styles.tabularText}>
                                {privacyHidden ? '••••' : reportingFmt}
                              </Text>
                              <Text variant="caption" tone="tertiary" style={styles.tabularText}>
                                {privacyHidden ? '••' : `${sharePct}%`}
                              </Text>
                            </View>
                          </View>

                          <View style={styles.catBarTrack}>
                            <View
                              style={[
                                styles.catBarFill,
                                {
                                  width: `${Math.max(3, sharePct)}%`,
                                  backgroundColor: isReporting
                                    ? colors.accent.primary
                                    : colors.chart.azure,
                                },
                              ]}
                            />
                          </View>
                        </View>
                      );
                    })}
                  </View>

                  <Divider />

                  {/* Account Distribution */}
                  <View style={styles.subGroup}>
                    <Text variant="caption" tone="tertiary">
                      Active net-worth accounts
                    </Text>
                    {analytics.accountDistribution.map((item, idx) => {
                      const acc = snapshot.accountsById.get(item.accountId);
                      const isLiability = item.accountClass === 'liability';
                      const isForeign = item.currency !== snapshot.ledger.reportingCurrency;
                      const repAbsFmt = formatMoneyParts(
                        createMoney(
                          absBigInt(item.reportingBalance.amountMinor),
                          item.reportingBalance.currency,
                        ),
                      ).formatted;
                      const nativeFmt = formatMoneyParts(item.nativeBalance).formatted;
                      const sharePct = clampPercent(item.sharePercent);
                      const iconColor = isLiability
                        ? colors.semantic.warning
                        : colors.accent.primary;

                      return (
                        <React.Fragment key={item.accountId}>
                          {idx > 0 ? <Divider /> : null}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Open ${acc?.name ?? 'Account'} details`}
                            onPress={() => router.push(`/account/${item.accountId}`)}
                            style={({ pressed }) => [
                              styles.accountDistRow,
                              pressed ? styles.rowPressed : undefined,
                            ]}
                          >
                            <View style={styles.categoryLeft}>
                              <View
                                style={[
                                  styles.categoryIconBox,
                                  isLiability ? styles.liabilityIconBox : undefined,
                                ]}
                              >
                                <AccountBadgeIcon kind={item.kind} color={iconColor} />
                              </View>
                              <View style={styles.categoryCopy}>
                                <Text variant="bodyMedium" numberOfLines={1}>
                                  {acc?.name ?? 'Account'}
                                </Text>
                                <Text variant="caption" tone="tertiary" numberOfLines={1}>
                                  {formatAccountKindLabel(item.kind)}
                                  {isForeign && !privacyHidden ? `  ${nativeFmt}` : ''}
                                </Text>
                              </View>
                            </View>

                            <View style={styles.categoryRight}>
                              <Text
                                variant="bodyMedium"
                                tone={
                                  item.reportingBalance.amountMinor < 0n ? 'warning' : 'primary'
                                }
                                style={styles.tabularText}
                              >
                                {privacyHidden
                                  ? '••••'
                                  : item.reportingBalance.amountMinor < 0n
                                    ? `−${repAbsFmt}`
                                    : repAbsFmt}
                              </Text>
                              <Text variant="caption" tone="tertiary" style={styles.tabularText}>
                                {privacyHidden
                                  ? '••'
                                  : isLiability && item.reportingBalance.amountMinor === 0n
                                    ? 'Paid off'
                                    : `${sharePct}%`}
                              </Text>
                            </View>
                            <ChevronRight
                              color={colors.text.tertiary}
                              size={16}
                              strokeWidth={1.75}
                            />
                          </Pressable>
                        </React.Fragment>
                      );
                    })}
                  </View>
                </Surface>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.bg.canvas,
    },
    centerState: {
      flex: 1,
      backgroundColor: colors.bg.canvas,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing[6],
      gap: spacing[3],
    },
    centerSubtitle: {
      textAlign: 'center',
    },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: layout.screenGutter,
      paddingTop: spacing[2],
      paddingBottom: spacing[3],
    },
    topActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    iconBtn: {
      width: layout.minTouchTarget,
      height: layout.minTouchTarget,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconBtnPressed: {
      backgroundColor: colors.bg.surface2,
    },
    addIconBtn: {
      width: layout.minTouchTarget,
      height: layout.minTouchTarget,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.action,
      alignItems: 'center',
      justifyContent: 'center',
    },
    addIconBtnPressed: {
      backgroundColor: colors.accent.actionPressed,
    },
    scrollContent: {
      paddingHorizontal: layout.screenGutter,
      paddingBottom: spacing[8],
      gap: spacing[5],
    },
    emptyCard: {
      gap: spacing[3],
    },
    emptyActions: {
      gap: spacing[2] + 2,
      marginTop: spacing[2],
    },
    periodSection: {
      gap: spacing[2],
    },
    periodBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    monthStepper: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.bg.surface1,
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      padding: 4,
    },
    stepBtn: {
      width: 36,
      height: 36,
      borderRadius: radii.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stepBtnPressed: {
      backgroundColor: colors.bg.surface3,
    },
    stepBtnDisabled: {
      opacity: 0.45,
    },
    monthLabelWrap: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing[1],
    },
    allTimePill: {
      height: 44,
      paddingHorizontal: spacing[4],
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    allTimePillActive: {
      backgroundColor: colors.accent.subtle,
      borderColor: colors.accent.primary,
    },
    monthChipRow: {
      gap: spacing[2],
    },
    monthChip: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 2,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    monthChipActive: {
      backgroundColor: colors.accent.subtle,
      borderColor: colors.accent.primary,
    },
    heroCard: {
      gap: spacing[4],
    },
    heroHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    heroLabel: {
      flex: 1,
    },
    rateBadge: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 2,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
    rateBadgeNegative: {
      backgroundColor: colors.semantic.dangerSubtle,
    },
    emptyPeriodBox: {
      gap: spacing[3],
      paddingTop: spacing[2],
    },
    emptyPeriodActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing[2],
    },
    flowGrid: {
      flexDirection: 'row',
      gap: spacing[4],
    },
    flowMetricCol: {
      flex: 1,
      gap: spacing[1] + 2,
    },
    flowBarTrack: {
      height: 6,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface3,
      overflow: 'hidden',
      marginTop: spacing[1],
    },
    flowBarFill: {
      height: '100%',
      borderRadius: radii.pill,
    },
    integrityRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      paddingTop: spacing[1],
    },
    integrityText: {
      flex: 1,
    },
    transferBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.semantic.infoSubtle,
      borderRadius: radii.sm,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2] + 2,
      gap: spacing[2],
    },
    transferBannerPressed: {
      opacity: 0.8,
    },
    transferBannerLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2] + 2,
    },
    transferBannerCopy: {
      flex: 1,
      gap: 2,
    },
    transferBannerTitle: {
      color: colors.semantic.transfer,
    },
    section: {
      gap: spacing[3],
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing[1],
    },
    segmentWrap: {
      flexDirection: 'row',
      backgroundColor: colors.bg.surface1,
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      padding: 3,
      gap: 2,
    },
    segmentBtn: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 1,
      borderRadius: radii.pill,
    },
    segmentBtnActive: {
      backgroundColor: colors.accent.subtle,
    },
    categoryCard: {
      gap: spacing[4],
    },
    stackedBarTrack: {
      flexDirection: 'row',
      height: 10,
      borderRadius: radii.pill,
      overflow: 'hidden',
      backgroundColor: colors.bg.surface3,
      gap: 2,
    },
    stackedSegment: {
      height: '100%',
    },
    categoryList: {
      gap: spacing[1],
    },
    categoryRow: {
      paddingVertical: spacing[3],
      gap: spacing[2],
    },
    rowPressed: {
      opacity: 0.72,
    },
    categoryRowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2] + 2,
    },
    categoryLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
      minWidth: 0,
    },
    categoryIconBox: {
      width: 36,
      height: 36,
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    liabilityIconBox: {
      backgroundColor: colors.semantic.warningSubtle,
    },
    categoryCopy: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    categoryRight: {
      alignItems: 'flex-end',
      gap: 2,
    },
    catBarTrack: {
      height: 5,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface3,
      overflow: 'hidden',
    },
    catBarFill: {
      height: '100%',
      borderRadius: radii.pill,
    },
    tabularText: {
      fontVariant: ['tabular-nums'],
    },
    distCard: {
      gap: spacing[4],
    },
    subGroup: {
      gap: spacing[3],
    },
    currencyItem: {
      gap: spacing[2],
    },
    currencyRowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    currencyLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
    },
    currencyBadge: {
      minWidth: 48,
      paddingHorizontal: spacing[2] + 2,
      paddingVertical: spacing[1] + 2,
      borderRadius: radii.sm,
      backgroundColor: colors.accent.subtle,
      alignItems: 'center',
    },
    currencyAmounts: {
      alignItems: 'flex-end',
      gap: 2,
    },
    accountDistRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2] + 2,
      paddingVertical: spacing[2],
    },
  });
}
