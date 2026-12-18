import { useThemedStyles } from '@/ui/theme';
import { useRouter, type Href } from 'expo-router';
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Bell,
  Eye,
  EyeOff,
  Plus,
  Settings,
  Sparkles,
  LockKeyhole,
} from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { createMoney, formatMoneyParts } from '@/core/money';
import { CashFlowSparkline } from '@/features/finance/components/CashFlowSparkline';
import { TransactionRow } from '@/features/finance/components/TransactionRow';
import { deriveFinanceAlerts } from '@/features/alerts/financeAlerts';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatAccountKindLabel,
  formatMoneyForDisplay,
  formatMonthHeading,
  resolveAccountIcon,
  resolveChartColor,
} from '@/features/finance/formatters';
import { Button, MoneyText, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing } from '@/ui/tokens';

export function CommandCenterScreen() {
  const styles = useThemedStyles(createStyles);
  const { width, fontScale } = useWindowDimensions();
  const stackActions = width < 340 * Math.max(1, fontScale);
  const router = useRouter();
  const { status, errorMessage, snapshot, privacyHidden, togglePrivacy, retryOpen, loadDemoData } =
    useFinance();

  if (status === 'loading') {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Unlocking encrypted ledger
        </Text>
      </SafeAreaView>
    );
  }

  if (status === 'error' || !snapshot) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <Surface level="surface1" radius="md" padding={5} style={styles.errorCard}>
          <Text variant="sectionTitle">Unable to open local ledger</Text>
          <Text variant="subhead" tone="secondary">
            {errorMessage ?? 'The encrypted database could not be unlocked on this device.'}
          </Text>
          <Button label="Try again" variant="primary" onPress={retryOpen} />
        </Surface>
      </SafeAreaView>
    );
  }

  const netWorthDisplay = formatMoneyForDisplay(snapshot.netWorth);
  // Sort by balance in the ledger reporting currency, highest first.
  const sortedAccounts = [...snapshot.accounts].sort((a, b) =>
    a.reportingBalance.amountMinor > b.reportingBalance.amountMinor
      ? -1
      : a.reportingBalance.amountMinor < b.reportingBalance.amountMinor
        ? 1
        : 0,
  );
  const liquidAssetsDisplay = formatMoneyForDisplay(snapshot.liquidAssets);
  const liabilitiesDisplay = formatMoneyForDisplay(snapshot.totalLiabilities);
  const monthNetDisplay = formatMoneyForDisplay(snapshot.thisMonthCashFlow.netCashFlow);
  const monthInDisplay = formatMoneyForDisplay(snapshot.thisMonthCashFlow.totalIncome);
  const monthOutDisplay = formatMoneyForDisplay(snapshot.thisMonthCashFlow.totalExpense);
  const monthName = formatMonthHeading(snapshot.currentMonthKey);
  const recentTransactions = snapshot.transactions.slice(0, 6);
  const hasAccounts = snapshot.accounts.length > 0;

  return (
    <SafeAreaView style={styles.root} edges={['top']}>
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Minimal top bar */}
        <View style={styles.topBar}>
          <View style={styles.brandRow}>
            <Text variant="sectionTitle" numberOfLines={1}>
              Overview
            </Text>
          </View>

          <View style={styles.topActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add transaction"
              onPress={() => router.push('/transaction/new')}
              style={({ pressed }) => [
                styles.headerAction,
                pressed ? styles.iconBtnPressed : undefined,
              ]}
            >
              <Plus color={colors.accent.primary} size={19} strokeWidth={2} />
              {width >= 380 * Math.max(1, fontScale) && (
                <Text variant="bodyMedium" tone="accent">Add</Text>
              )}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open alerts"
              onPress={() => router.push('/alerts' as Href)}
              style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
            >
              <Bell color={colors.text.secondary} size={20} strokeWidth={2} />
              {deriveFinanceAlerts(snapshot).length > 0 && <View style={styles.alertDot} />}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open settings"
              onPress={() => router.push('/settings')}
              style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
            >
              <Settings color={colors.text.secondary} size={20} strokeWidth={2} />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={privacyHidden ? 'Show amounts' : 'Hide amounts'}
              onPress={togglePrivacy}
              style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
            >
              {privacyHidden ? (
                <EyeOff color={colors.text.secondary} size={20} strokeWidth={2} />
              ) : (
                <Eye color={colors.text.secondary} size={20} strokeWidth={2} />
              )}
            </Pressable>
          </View>
        </View>

        {/* Net worth stays prominent while the rest of the dashboard stays quiet. */}
        <View style={styles.heroBlock}>
          <Text variant="subhead" tone="secondary">
            Net worth
          </Text>
          <MoneyText
            variant="balanceHero"
            kind={netWorthDisplay.isNegative ? 'expense' : 'neutral'}
            currencyLabel={netWorthDisplay.currencyLabel}
            majorFormatted={netWorthDisplay.majorFormatted}
            minorFormatted={netWorthDisplay.minorFormatted}
            privacyHidden={privacyHidden}
          />
          <View style={styles.heroDeltaRow}>
            {snapshot.thisMonthCashFlow.netCashFlow.amountMinor !== 0n ? (
              <>
                <MoneyText
                  variant="subhead"
                  kind={monthNetDisplay.isNegative ? 'expense' : 'income'}
                  currencyLabel={monthNetDisplay.currencyLabel}
                  majorFormatted={monthNetDisplay.majorFormatted}
                  minorFormatted={monthNetDisplay.minorFormatted}
                  privacyHidden={privacyHidden}
                />
                <Text variant="subhead" tone="secondary">
                  in {monthName}
                </Text>
              </>
            ) : (
              <Text variant="subhead" tone="tertiary">
                No income or spending logged in {monthName}
              </Text>
            )}
          </View>
          {hasAccounts ? (
            <View style={styles.heroSplitRow}>
              <View style={styles.heroSplitItem}>
                <Text variant="caption" tone="tertiary">
                  Cash & Bank
                </Text>
                <MoneyText
                  variant="subhead"
                  kind={liquidAssetsDisplay.isNegative ? 'expense' : 'neutral'}
                  currencyLabel={liquidAssetsDisplay.currencyLabel}
                  majorFormatted={liquidAssetsDisplay.majorFormatted}
                  minorFormatted={liquidAssetsDisplay.minorFormatted}
                  privacyHidden={privacyHidden}
                />
              </View>
              <View style={styles.heroSplitDivider} />
              <View style={styles.heroSplitItem}>
                <Text variant="caption" tone="tertiary">
                  Card & Debt
                </Text>
                <MoneyText
                  variant="subhead"
                  kind={snapshot.totalLiabilities.amountMinor > 0n ? 'expense' : 'neutral'}
                  currencyLabel={liabilitiesDisplay.currencyLabel}
                  majorFormatted={liabilitiesDisplay.majorFormatted}
                  minorFormatted={liabilitiesDisplay.minorFormatted}
                  privacyHidden={privacyHidden}
                />
              </View>
            </View>
          ) : null}
        </View>

        {/* Quick action pills */}
        <View style={[styles.quickActionRow, stackActions && styles.stackedActions]}>
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              router.push(hasAccounts ? '/transaction/new?type=expense' : '/account/new')
            }
            style={({ pressed }) => [
              styles.primaryPill,
              stackActions && styles.stackedPill,
              pressed ? styles.primaryPillPressed : undefined,
            ]}
          >
            <ArrowUpRight color={colors.text.onAccent} size={17} strokeWidth={2.2} />
            <Text variant="bodyMedium" tone="onAccent">
              Spend
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() =>
              router.push(hasAccounts ? '/transaction/new?type=income' : '/account/new')
            }
            style={({ pressed }) => [
              styles.secondaryPill,
              stackActions && styles.stackedPill,
              pressed ? styles.secondaryPillPressed : undefined,
            ]}
          >
            <ArrowDownLeft color={colors.accent.primary} size={17} strokeWidth={2} />
            <Text variant="bodyMedium">Income</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() =>
              router.push(snapshot.accounts.length >= 2 ? '/transfer/new' : '/account/new')
            }
            style={({ pressed }) => [
              styles.secondaryPill,
              stackActions && styles.stackedPill,
              pressed ? styles.secondaryPillPressed : undefined,
            ]}
          >
            <ArrowLeftRight color={colors.text.secondary} size={16} strokeWidth={2} />
            <Text variant="bodyMedium">Transfer</Text>
          </Pressable>
        </View>

        <View style={styles.quickActionRow}>
          <Pressable accessibilityRole="button" onPress={() => router.push('/reservations' as Href)} style={styles.secondaryPill}>
            <LockKeyhole color={colors.accent.primary} size={17} />
            <Text variant="bodyMedium">Reserved money</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => router.push('/assistant' as Href)} style={styles.secondaryPill}>
            <Sparkles color={colors.accent.primary} size={17} />
            <Text variant="bodyMedium">Money assistant</Text>
          </Pressable>
        </View>

        {/* Accounts rail or genuine empty state */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text variant="sectionTitle">Accounts</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/(tabs)/accounts')}
              style={styles.textActionBtn}
            >
              <Text variant="subhead" tone="accent">
                Manage
              </Text>
            </Pressable>
          </View>

          {!hasAccounts ? (
            <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
              <Text variant="sectionTitle">Start your ledger</Text>
              <Text variant="subhead" tone="secondary">
                Add a bank, mobile wallet, or cash account to track real balances offline. Or load
                sample data to explore the dashboard immediately.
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
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.accountsRail}
            >
              {sortedAccounts.map(({ account, balance, reportingBalance, creditCard }) => {
                const Icon = resolveAccountIcon(account.kind);
                const isCreditCard = account.kind === 'credit_card' && creditCard !== null;
                const displayMoney = isCreditCard ? creditCard.amountOwed : balance.totalBalance;
                const balDisplay = formatMoneyForDisplay(displayMoney);
                const isForeign = account.currency !== snapshot.ledger.reportingCurrency;
                const repFormatted = isForeign
                  ? formatMoneyParts(
                      createMoney(reportingBalance.amountMinor, reportingBalance.currency),
                    ).formatted
                  : null;

                return (
                  <Pressable
                    key={account.id}
                    accessibilityRole="button"
                    accessibilityLabel={`${account.name}, ${formatAccountKindLabel(account.kind)}`}
                    onPress={() => router.push(`/account/${account.id}`)}
                    style={({ pressed }) => [
                      styles.accountCard,
                      pressed ? styles.accountCardPressed : undefined,
                    ]}
                  >
                    <View style={styles.accountTopRow}>
                      <View
                        style={[
                          styles.accountIconBox,
                          isCreditCard ? styles.creditCardIconBox : undefined,
                        ]}
                      >
                        <Icon
                          color={isCreditCard ? colors.semantic.warning : colors.accent.primary}
                          size={18}
                          strokeWidth={1.75}
                        />
                      </View>
                      <Text variant="caption" tone={isCreditCard ? 'warning' : 'tertiary'}>
                        {isCreditCard ? 'Card' : account.currency}
                      </Text>
                    </View>

                    <View style={styles.accountMeta}>
                      <Text variant="bodyMedium" numberOfLines={1}>
                        {account.name}
                      </Text>
                      <Text variant="caption" tone="tertiary" numberOfLines={1}>
                        {isCreditCard
                          ? creditCard.amountOwed.amountMinor > 0n
                            ? 'Balance owed'
                            : 'Paid off'
                          : formatAccountKindLabel(account.kind)}
                      </Text>
                    </View>

                    <View style={styles.accountBalanceWrap}>
                      <MoneyText
                        variant="amountRow"
                        kind={
                          isCreditCard ? 'neutral' : balDisplay.isNegative ? 'expense' : 'neutral'
                        }
                        currencyLabel={balDisplay.currencyLabel}
                        majorFormatted={balDisplay.majorFormatted}
                        minorFormatted={balDisplay.minorFormatted}
                        privacyHidden={privacyHidden}
                      />
                      {repFormatted && !privacyHidden ? (
                        <Text variant="caption" tone="tertiary" numberOfLines={1}>
                          {repFormatted}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}

              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/account/new')}
                style={({ pressed }) => [
                  styles.addAccountTile,
                  pressed ? styles.accountCardPressed : undefined,
                ]}
              >
                <Plus color={colors.text.secondary} size={22} strokeWidth={1.75} />
                <Text variant="subhead" tone="secondary">
                  New account
                </Text>
              </Pressable>
            </ScrollView>
          )}
        </View>

        {/* Recent activity */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text variant="sectionTitle">Recent activity</Text>
            {snapshot.transactions.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/(tabs)/activity')}
                style={styles.textActionBtn}
              >
                <Text variant="subhead" tone="accent">
                  See all
                </Text>
              </Pressable>
            ) : null}
          </View>

          {recentTransactions.length === 0 ? (
            <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
              <Text variant="bodyMedium">No transactions yet</Text>
              <Text variant="subhead" tone="secondary">
                {hasAccounts
                  ? 'Record an expense, income, or transfer to see your cash flow update live.'
                  : 'Create an account first, or load sample data to explore real transactions.'}
              </Text>
              {hasAccounts ? (
                <Button
                  label="Add transaction"
                  variant="primary"
                  onPress={() => router.push('/transaction/new')}
                />
              ) : null}
            </Surface>
          ) : (
            <Surface level="surface1" radius="md" style={styles.listSurface}>
              {recentTransactions.map((stored, idx) => (
                <TransactionRow
                  key={stored.aggregate.id}
                  stored={stored}
                  accountsById={snapshot.accountsById}
                  categoriesById={snapshot.categoriesById}
                  privacyHidden={privacyHidden}
                  hasReceipt={snapshot.receiptsByTransactionId.has(stored.aggregate.id)}
                  showDivider={idx < recentTransactions.length - 1}
                  onPress={(txId) => router.push(`/transaction/${txId}`)}
                />
              ))}
            </Surface>
          )}
        </View>

        {/* Monthly Cash Flow panel */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text variant="sectionTitle">{monthName} cash flow</Text>
            {snapshot.thisMonthCashFlow.excludedTransferCount > 0 ? (
              <Text variant="caption" tone="tertiary">
                {snapshot.thisMonthCashFlow.excludedTransferCount} transfer
                {snapshot.thisMonthCashFlow.excludedTransferCount === 1 ? '' : 's'} excluded
              </Text>
            ) : null}
          </View>

          <Surface level="surface1" radius="md" padding={5} style={styles.cashFlowCard}>
            <View style={styles.cashFlowTotalsRow}>
              <View style={styles.cashFlowCol}>
                <Text variant="caption" tone="secondary">
                  Money in
                </Text>
                <MoneyText
                  variant="amountRow"
                  kind={monthInDisplay.isPositive ? 'income' : 'neutral'}
                  currencyLabel={monthInDisplay.currencyLabel}
                  majorFormatted={monthInDisplay.majorFormatted}
                  minorFormatted={monthInDisplay.minorFormatted}
                  privacyHidden={privacyHidden}
                />
              </View>

              <View style={styles.cashFlowDivider} />

              <View style={styles.cashFlowCol}>
                <Text variant="caption" tone="secondary">
                  Money out
                </Text>
                <MoneyText
                  variant="amountRow"
                  kind={monthOutDisplay.isPositive ? 'expense' : 'neutral'}
                  currencyLabel={monthOutDisplay.currencyLabel}
                  majorFormatted={monthOutDisplay.majorFormatted}
                  minorFormatted={monthOutDisplay.minorFormatted}
                  privacyHidden={privacyHidden}
                />
              </View>
            </View>

            <CashFlowSparkline buckets={snapshot.dailyBuckets} privacyHidden={privacyHidden} />

            {snapshot.topExpenseCategories.length > 0 ? (
              <View style={styles.topCategoriesWrap}>
                <Text variant="caption" tone="secondary">
                  Top spending in {monthName}
                </Text>
                {snapshot.topExpenseCategories.map((item) => {
                  const amtDisplay = formatMoneyForDisplay(item.amount);
                  const barColor = resolveChartColor(item.category.color);
                  return (
                    <View key={item.category.id} style={styles.categoryRow}>
                      <View style={styles.categoryLabelRow}>
                        <View style={styles.categoryTitleWrap}>
                          <View style={[styles.categoryDot, { backgroundColor: barColor }]} />
                          <Text variant="subhead" numberOfLines={1}>
                            {item.category.name}
                          </Text>
                        </View>
                        <MoneyText
                          variant="subhead"
                          kind="neutral"
                          currencyLabel={amtDisplay.currencyLabel}
                          majorFormatted={amtDisplay.majorFormatted}
                          minorFormatted={amtDisplay.minorFormatted}
                          privacyHidden={privacyHidden}
                        />
                      </View>
                      <View style={styles.progressTrack}>
                        <View
                          style={[
                            styles.progressFill,
                            {
                              width: `${Math.max(4, item.sharePercent)}%`,
                              backgroundColor: barColor,
                            },
                          ]}
                        />
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </Surface>
        </View>

        {!snapshot.demoDataLoaded && hasAccounts && snapshot.transactions.length === 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={loadDemoData}
            style={({ pressed }) => [
              styles.demoBanner,
              pressed ? styles.iconBtnPressed : undefined,
            ]}
          >
            <Sparkles color={colors.accent.primary} size={16} strokeWidth={1.75} />
            <Text variant="subhead" tone="secondary">
              Want to preview with realistic entries? Tap to load sample data
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
    root: {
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
    errorCard: {
      width: '100%',
      gap: spacing[3],
    },
    scrollContent: {
      paddingHorizontal: spacing[4],
      paddingTop: spacing[2],
      paddingBottom: spacing[8],
      gap: spacing[6],
    },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    brandRow: {
      flex: 1,
      flexShrink: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
      marginRight: spacing[2],
    },
    topActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    iconBtn: {
      width: layout.minTouchTarget,
      height: layout.minTouchTarget,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconBtnPressed: {
      opacity: 0.55,
    },
    headerAction: {
      minHeight: 38,
      paddingHorizontal: spacing[3],
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[1],
    },
    heroBlock: {
      gap: spacing[1],
      paddingVertical: spacing[2],
    },
    heroDeltaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      marginTop: spacing[1],
    },
    heroSplitRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[4],
      marginTop: spacing[2],
      paddingTop: spacing[2],
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border.hairline,
    },
    heroSplitItem: {
      gap: 2,
    },
    heroSplitDivider: {
      width: StyleSheet.hairlineWidth,
      height: 26,
      backgroundColor: colors.border.hairline,
    },
    quickActionRow: {
      flexDirection: 'row',
      gap: spacing[2],
    },
    alertDot: {
      position: 'absolute',
      top: 8,
      right: 8,
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.accent.primary,
    },
    stackedActions: {
      flexDirection: 'column',
    },
    stackedPill: {
      flex: 0,
    },
    primaryPill: {
      flex: 1,
      minHeight: layout.minTouchTarget,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.primary,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: spacing[1],
    },
    primaryPillPressed: {
      backgroundColor: colors.accent.pressed,
    },
    secondaryPill: {
      flex: 1,
      minHeight: layout.minTouchTarget,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: spacing[1],
    },
    secondaryPillPressed: {
      backgroundColor: colors.bg.surface3,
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
    textActionBtn: {
      minHeight: 36,
      justifyContent: 'center',
      paddingHorizontal: spacing[1],
    },
    accountsRail: {
      gap: spacing[3],
      paddingRight: spacing[2],
    },
    accountCard: {
      width: 172,
      backgroundColor: colors.bg.surface1,
      borderRadius: radii.md,
      padding: spacing[4],
      gap: spacing[3],
    },
    accountCardPressed: {
      backgroundColor: colors.bg.surface2,
    },
    accountTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    accountIconBox: {
      width: 28,
      height: 28,
      alignItems: 'center',
      justifyContent: 'center',
    },
    creditCardIconBox: {
      backgroundColor: 'transparent',
    },
    accountMeta: {
      gap: 2,
    },
    accountBalanceWrap: {
      gap: 2,
      marginTop: spacing[1],
    },
    addAccountTile: {
      width: 120,
      backgroundColor: colors.bg.surface1,
      borderRadius: radii.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
      padding: spacing[4],
    },
    cashFlowCard: {
      gap: spacing[4],
    },
    cashFlowTotalsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[4],
    },
    cashFlowCol: {
      flex: 1,
      gap: spacing[1],
    },
    cashFlowDivider: {
      width: StyleSheet.hairlineWidth,
      height: 32,
      backgroundColor: colors.border.hairline,
    },
    topCategoriesWrap: {
      gap: spacing[3],
      paddingTop: spacing[2],
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border.hairline,
    },
    categoryRow: {
      gap: 6,
    },
    categoryLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
    },
    categoryTitleWrap: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    categoryDot: {
      width: 8,
      height: 8,
      borderRadius: radii.pill,
    },
    progressTrack: {
      height: 4,
      borderRadius: radii.xs,
      backgroundColor: colors.bg.surface4,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      borderRadius: radii.xs,
    },
    listSurface: {
      overflow: 'hidden',
    },
    emptyCard: {
      gap: spacing[3],
    },
    emptyActions: {
      gap: spacing[2],
      marginTop: spacing[1],
    },
    demoBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      backgroundColor: colors.bg.surface1,
      borderRadius: radii.md,
      padding: spacing[4],
    },
  });
}
