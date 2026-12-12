import { useRouter, type Href } from 'expo-router';
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Eye,
  EyeOff,
  Lock,
  Plus,
  ScanLine,
  Settings,
  Sparkles,
} from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { createMoney, formatMoneyParts } from '@/core/money';
import { CashFlowSparkline } from '@/features/finance/components/CashFlowSparkline';
import { TransactionRow } from '@/features/finance/components/TransactionRow';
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
  const router = useRouter();
  const {
    status,
    errorMessage,
    snapshot,
    privacyHidden,
    togglePrivacy,
    retryOpen,
    loadDemoData,
    isAuthenticated,
    syncStatus,
    pendingOutboxCount,
  } = useFinance();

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
  const liquidAssetsDisplay = formatMoneyForDisplay(snapshot.liquidAssets);
  const liabilitiesDisplay = formatMoneyForDisplay(snapshot.totalLiabilities);
  const monthNetDisplay = formatMoneyForDisplay(snapshot.thisMonthCashFlow.netCashFlow);
  const monthInDisplay = formatMoneyForDisplay(snapshot.thisMonthCashFlow.totalIncome);
  const monthOutDisplay = formatMoneyForDisplay(snapshot.thisMonthCashFlow.totalExpense);
  const monthName = formatMonthHeading(snapshot.currentMonthKey);
  const recentTransactions = snapshot.transactions.slice(0, 6);
  const hasAccounts = snapshot.accounts.length > 0;

  const syncBadgeLabel = !isAuthenticated
    ? 'Local-only · Encrypted'
    : syncStatus === 'syncing'
      ? 'Syncing...'
      : pendingOutboxCount > 0
        ? `Offline — ${pendingOutboxCount} changes queued`
        : syncStatus === 'offline'
          ? 'Offline — Saved on device'
          : 'Synced';

  return (
    <SafeAreaView style={styles.root} edges={['top']}>
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Minimal top bar */}
        <View style={styles.topBar}>
          <Pressable
            style={styles.brandRow}
            onPress={() => router.push((isAuthenticated ? '/settings' : '/auth/login') as Href)}
            accessibilityRole="button"
            accessibilityLabel="Account and sync status"
          >
            <View style={styles.statusDot} />
            <View style={{ flexShrink: 1 }}>
              <Text variant="sectionTitle" numberOfLines={1}>
                {snapshot.ledger.name}
              </Text>
              <View style={styles.offlineBadge}>
                <Lock color={colors.text.tertiary} size={11} strokeWidth={2} />
                <Text variant="caption" tone="tertiary" numberOfLines={1}>
                  {syncBadgeLabel}
                </Text>
              </View>
            </View>
          </Pressable>

          <View style={styles.topActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open settings"
              onPress={() => router.push('/settings')}
              style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
            >
              <Settings color={colors.text.secondary} size={20} strokeWidth={1.75} />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={privacyHidden ? 'Show amounts' : 'Hide amounts'}
              onPress={togglePrivacy}
              style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
            >
              {privacyHidden ? (
                <EyeOff color={colors.text.primary} size={20} strokeWidth={1.75} />
              ) : (
                <Eye color={colors.text.secondary} size={20} strokeWidth={1.75} />
              )}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add transaction"
              onPress={() => router.push('/transaction/new')}
              style={({ pressed }) => [
                styles.addIconBtn,
                pressed ? styles.addIconBtnPressed : undefined,
              ]}
            >
              <Plus color={colors.text.onAccent} size={20} strokeWidth={2.25} />
            </Pressable>
          </View>
        </View>

        {/* Hero Net Worth — floats directly on pure #000000 AMOLED canvas */}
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
        <View style={styles.quickActionRow}>
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              router.push(hasAccounts ? '/transaction/new?type=expense' : '/account/new')
            }
            style={({ pressed }) => [
              styles.primaryPill,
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
              pressed ? styles.secondaryPillPressed : undefined,
            ]}
          >
            <ArrowLeftRight color={colors.semantic.transfer} size={16} strokeWidth={2} />
            <Text variant="bodyMedium">Transfer</Text>
          </Pressable>
        </View>

        {/* Direct Scan Receipt -> Draft -> Approve & Save entry point */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Scan receipt"
          onPress={() => router.push(hasAccounts ? '/receipt/scan' : '/account/new')}
          style={({ pressed }) => [
            styles.scanReceiptBar,
            pressed ? styles.secondaryPillPressed : undefined,
          ]}
        >
          <View style={styles.scanIconWrap}>
            <ScanLine color={colors.accent.primary} size={17} strokeWidth={2} />
          </View>
          <View style={styles.scanCopyCol}>
            <Text variant="bodyMedium">Scan receipt</Text>
            <Text variant="caption" tone="secondary">
              Offline OCR draft · Approve before saving
            </Text>
          </View>
          <Text variant="caption" tone="accent">
            Scan
          </Text>
        </Pressable>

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
              {snapshot.accounts.map(({ account, balance, reportingBalance, creditCard }) => {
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

const styles = StyleSheet.create({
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
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.primary,
  },
  offlineBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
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
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnPressed: {
    backgroundColor: colors.bg.surface3,
  },
  addIconBtn: {
    width: layout.minTouchTarget,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addIconBtnPressed: {
    backgroundColor: colors.accent.pressed,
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
  primaryPill: {
    flex: 1.15,
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: spacing[3],
  },
  primaryPillPressed: {
    backgroundColor: colors.accent.pressed,
  },
  secondaryPill: {
    flex: 1,
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: spacing[3],
  },
  secondaryPillPressed: {
    backgroundColor: colors.bg.surface3,
  },
  scanReceiptBar: {
    minHeight: 56,
    borderRadius: radii.md,
    backgroundColor: colors.bg.surface1,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  scanIconWrap: {
    width: 34,
    height: 34,
    borderRadius: radii.sm,
    backgroundColor: colors.accent.subtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scanCopyCol: {
    flex: 1,
    gap: 2,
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
    width: 36,
    height: 36,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  creditCardIconBox: {
    backgroundColor: colors.semantic.warningSubtle,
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
