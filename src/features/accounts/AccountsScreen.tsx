import { useThemedStyles } from "@/ui/theme";
import { useRouter } from 'expo-router';
import {
  Archive,
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Eye,
  EyeOff,
  Plus,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { createMoney, formatMoneyParts } from '@/core/money';
import type { AccountWithBalance } from '@/data/localRuntime';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatAccountKindLabel,
  formatMoneyForDisplay,
  resolveAccountIcon,
} from '@/features/finance/formatters';
import { Button, Divider, MoneyText, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing } from '@/ui/tokens';

function utilizationColor(pct: number, isOverLimit: boolean): string {
  if (isOverLimit || pct >= 100) return colors.semantic.danger;
  if (pct >= 70) return colors.semantic.warning;
  return colors.accent.primary;
}

export function AccountsScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const { status, snapshot, privacyHidden, togglePrivacy, loadDemoData, archiveAccount } = useFinance();
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  if (status === 'loading' || !snapshot) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Loading accounts
        </Text>
      </SafeAreaView>
    );
  }

  const netWorthDisplay = formatMoneyForDisplay(snapshot.netWorth);
  const assetsDisplay = formatMoneyForDisplay(snapshot.totalAssets);
  const liabilitiesDisplay = formatMoneyForDisplay(snapshot.totalLiabilities);
  const hasAnyAccounts = snapshot.accounts.length > 0 || snapshot.archivedAccounts.length > 0;
  const canTransfer = snapshot.accounts.length >= 2;
  const emptyDuplicates = snapshot.accounts.filter(({ account, balance }) =>
    balance.totalBalance.amountMinor === 0n &&
    snapshot.accounts.some(({ account: other }) =>
      other.id !== account.id && other.name.trim().toLowerCase() === account.name.trim().toLowerCase() &&
      other.kind === account.kind && other.currency === account.currency) &&
    !snapshot.transactions.some((tx) => tx.aggregate.lines.some((line) => line.accountId === account.id)) &&
    !snapshot.savingsGoals.some((goal) => goal.linkedAccountId === account.id) &&
    !snapshot.reservations.some((reservation) => reservation.accountId === account.id),
  );

  const renderAssetRow = (item: AccountWithBalance, isLast: boolean, archived = false) => {
    const { account, balance, reportingBalance } = item;
    const Icon = resolveAccountIcon(account.kind);
    const balDisplay = formatMoneyForDisplay(balance.totalBalance);
    const isForeign = account.currency !== snapshot.ledger.reportingCurrency;
    const repFormatted = isForeign
      ? formatMoneyParts(createMoney(reportingBalance.amountMinor, reportingBalance.currency))
          .formatted
      : null;

    return (
      <View key={account.id}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${account.name}, ${formatAccountKindLabel(account.kind)}`}
          onPress={() => router.push(`/account/${account.id}`)}
          style={({ pressed }) => [styles.accountRow, pressed ? styles.rowPressed : undefined]}
        >
          <View style={styles.iconBox}>
            <Icon
              color={archived ? colors.text.tertiary : colors.accent.primary}
              size={19}
              strokeWidth={1.75}
            />
          </View>

          <View style={styles.middle}>
            <Text variant="bodyMedium" tone={archived ? 'secondary' : 'primary'} numberOfLines={1}>
              {account.name}
            </Text>
            <Text variant="subhead" tone="tertiary" numberOfLines={1}>
              {formatAccountKindLabel(account.kind)}
              {account.institution ? `  ${account.institution}` : ''}
              {!account.includeInNetWorth ? '  Excluded' : ''}
            </Text>
          </View>

          <View style={styles.trailing}>
            <MoneyText
              variant="amountRow"
              kind={archived ? 'neutral' : balDisplay.isNegative ? 'expense' : 'neutral'}
              currencyLabel={balDisplay.currencyLabel}
              majorFormatted={balDisplay.majorFormatted}
              minorFormatted={balDisplay.minorFormatted}
              privacyHidden={privacyHidden}
              align="right"
              style={archived ? styles.mutedAmount : undefined}
            />
            {repFormatted && !privacyHidden ? (
              <Text variant="caption" tone="tertiary" numberOfLines={1}>
                {repFormatted}
              </Text>
            ) : null}
          </View>
        </Pressable>
        {!isLast ? <Divider insetLeft={68} /> : null}
      </View>
    );
  };

  const renderLiabilityCard = (item: AccountWithBalance, isLast: boolean) => {
    const { account, balance, creditCard } = item;
    const isCreditCard = account.kind === 'credit_card' && creditCard !== null;
    const owedMoney = isCreditCard ? creditCard.amountOwed : balance.totalBalance;
    const owedDisplay = formatMoneyForDisplay(owedMoney);
    const hasCreditSurplus = isCreditCard && creditCard.creditBalance.amountMinor > 0n;
    const surplusDisplay = hasCreditSurplus
      ? formatMoneyForDisplay(creditCard.creditBalance)
      : null;

    const pct =
      isCreditCard && creditCard.utilizationPercent !== null
        ? Number(creditCard.utilizationPercent)
        : null;
    const barColor =
      pct !== null && isCreditCard
        ? utilizationColor(pct, creditCard.isOverLimit)
        : colors.semantic.warning;
    const availFormatted =
      isCreditCard && creditCard.availableCredit !== null
        ? formatMoneyParts(creditCard.availableCredit).formatted
        : null;
    const limitFormatted =
      isCreditCard && creditCard.creditLimit !== null
        ? formatMoneyParts(creditCard.creditLimit).formatted
        : null;

    const scheduleParts: string[] = [];
    if (account.institution) scheduleParts.push(account.institution);
    if (account.paymentDueDay !== null) scheduleParts.push(`Due day ${account.paymentDueDay}`);
    if (scheduleParts.length === 0) scheduleParts.push(formatAccountKindLabel(account.kind));

    return (
      <View key={account.id}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${account.name}, ${formatAccountKindLabel(account.kind)}`}
          onPress={() => router.push(`/account/${account.id}`)}
          style={({ pressed }) => [styles.liabilityRow, pressed ? styles.rowPressed : undefined]}
        >
          <View style={styles.liabilityHeader}>
            <View style={[styles.iconBox, styles.liabilityIconBox]}>
              <CreditCard
                color={
                  isCreditCard && creditCard.isOverLimit
                    ? colors.semantic.danger
                    : colors.semantic.warning
                }
                size={19}
                strokeWidth={1.75}
              />
            </View>

            <View style={styles.middle}>
              <Text variant="bodyMedium" numberOfLines={1}>
                {account.name}
              </Text>
              <Text variant="subhead" tone="tertiary" numberOfLines={1}>
                {scheduleParts.join('  ')}
              </Text>
            </View>

            <View style={styles.trailing}>
              {hasCreditSurplus && surplusDisplay ? (
                <>
                  <MoneyText
                    variant="amountRow"
                    kind="income"
                    currencyLabel={surplusDisplay.currencyLabel}
                    majorFormatted={surplusDisplay.majorFormatted}
                    minorFormatted={surplusDisplay.minorFormatted}
                    privacyHidden={privacyHidden}
                    align="right"
                  />
                  <Text variant="caption" tone="accent">
                    Credit balance
                  </Text>
                </>
              ) : (
                <>
                  <MoneyText
                    variant="amountRow"
                    kind="neutral"
                    currencyLabel={owedDisplay.currencyLabel}
                    majorFormatted={owedDisplay.majorFormatted}
                    minorFormatted={owedDisplay.minorFormatted}
                    privacyHidden={privacyHidden}
                    align="right"
                  />
                  <Text
                    variant="caption"
                    tone={
                      isCreditCard && creditCard.isOverLimit
                        ? 'danger'
                        : owedMoney.amountMinor > 0n
                          ? 'warning'
                          : 'tertiary'
                    }
                  >
                    {owedMoney.amountMinor > 0n ? 'Owed' : 'Paid off'}
                  </Text>
                </>
              )}
            </View>
          </View>

          {isCreditCard && pct !== null && limitFormatted && availFormatted ? (
            <View style={styles.utilizationBlock}>
              <View style={styles.progressTrack}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      width: `${Math.min(100, Math.max(pct > 0 ? 3 : 0, pct))}%`,
                      backgroundColor: barColor,
                    },
                  ]}
                />
              </View>
              <View style={styles.utilizationMeta}>
                <Text variant="caption" tone="secondary">
                  {privacyHidden ? 'Available hidden' : `Available ${availFormatted}`}
                </Text>
                <Text variant="caption" tone={creditCard.isOverLimit ? 'danger' : 'tertiary'}>
                  {privacyHidden ? `${pct}% used` : `${pct}% of ${limitFormatted}`}
                </Text>
              </View>
            </View>
          ) : null}

          {isCreditCard && canTransfer ? (
            <View style={styles.cardFooterRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Pay ${account.name}`}
                onPress={() =>
                  router.push({
                    pathname: '/transfer/new',
                    params: {
                      toAccountId: account.id,
                      ...(creditCard.amountOwed.amountMinor > 0n
                        ? { suggestedAmountMinor: creditCard.amountOwed.amountMinor.toString() }
                        : {}),
                    },
                  })
                }
                style={({ pressed }) => [
                  styles.payCardPill,
                  pressed ? styles.payCardPillPressed : undefined,
                ]}
              >
                <ArrowLeftRight color={colors.accent.primary} size={14} strokeWidth={2} />
                <Text variant="caption" tone="accent">
                  Pay card
                </Text>
              </Pressable>
            </View>
          ) : null}
        </Pressable>
        {!isLast ? <Divider insetLeft={spacing[4]} /> : null}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.root} edges={['top']}>
      <View style={styles.topBar}>
        <Text variant="screenTitle">Accounts</Text>
        <View style={styles.topActions}>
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
            accessibilityLabel="Add account"
            onPress={() => router.push('/account/new')}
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
        {emptyDuplicates.length > 0 && (
          <Surface level="surface1" radius="md" padding={4}>
            <Text variant="bodyMedium">Possible duplicate accounts</Text>
            <Text variant="subhead" tone="secondary">These matching accounts have no recorded activity. Review before archiving.</Text>
            {emptyDuplicates.map(({ account }) => (
              <Button key={account.id} variant="ghost"
                label={`Archive ${account.name} · ${new Date(account.createdAt).toLocaleDateString()}`}
                onPress={() => Alert.alert('Archive empty account?', 'This hides the account and can be undone from Archived accounts.', [
                  { text: 'Cancel', style: 'cancel' },
                  { text: 'Archive', onPress: () => {
                    try { archiveAccount(account.id); }
                    catch (error) { Alert.alert('Could not archive', error instanceof Error ? error.message : 'Try again.'); }
                  } },
                ])} />
            ))}
          </Surface>
        )}
        {/* Net worth leads the account overview */}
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
          <View style={styles.heroSplitRow}>
            <View style={styles.heroSplitItem}>
              <Text variant="caption" tone="tertiary">
                Assets
              </Text>
              <MoneyText
                variant="subhead"
                kind="neutral"
                currencyLabel={assetsDisplay.currencyLabel}
                majorFormatted={assetsDisplay.majorFormatted}
                minorFormatted={assetsDisplay.minorFormatted}
                privacyHidden={privacyHidden}
              />
            </View>
            <View style={styles.heroSplitDivider} />
            <View style={styles.heroSplitItem}>
              <Text variant="caption" tone="tertiary">
                Debt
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
        </View>

        {/* Action pills */}
        <View style={styles.actionRow}>
          <Pressable
            accessibilityRole="button"
            disabled={!canTransfer}
            onPress={() => router.push('/transfer/new')}
            style={({ pressed }) => [
              styles.primaryPill,
              !canTransfer ? styles.pillDisabled : undefined,
              pressed && canTransfer ? styles.primaryPillPressed : undefined,
            ]}
          >
            <ArrowLeftRight
              color={canTransfer ? colors.text.onAccent : colors.text.disabled}
              size={16}
              strokeWidth={2.1}
            />
            <Text variant="bodyMedium" tone={canTransfer ? 'onAccent' : 'disabled'}>
              Transfer
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/account/new')}
            style={({ pressed }) => [
              styles.secondaryPill,
              pressed ? styles.secondaryPillPressed : undefined,
            ]}
          >
            <Plus color={colors.text.primary} size={17} strokeWidth={2} />
            <Text variant="bodyMedium">Add account</Text>
          </Pressable>
        </View>

        {!hasAnyAccounts ? (
          <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
            <Text variant="sectionTitle">No accounts yet</Text>
            <Text variant="subhead" tone="secondary">
              Add your bank accounts, wallets, cash, or credit cards to track net worth offline.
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
            {/* Asset accounts */}
            {snapshot.assetAccounts.length > 0 ? (
              <View style={styles.section}>
                <View style={styles.sectionHeaderRow}>
                  <Text variant="sectionTitle">Assets</Text>
                  <Text variant="caption" tone="tertiary">
                    {snapshot.assetAccounts.length} active
                  </Text>
                </View>
                <Surface level="surface1" radius="md" style={styles.groupSurface}>
                  {snapshot.assetAccounts.map((item, idx) =>
                    renderAssetRow(item, idx === snapshot.assetAccounts.length - 1),
                  )}
                </Surface>
              </View>
            ) : null}

            {/* Credit cards & liabilities */}
            {snapshot.liabilityAccounts.length > 0 ? (
              <View style={styles.section}>
                <View style={styles.sectionHeaderRow}>
                  <Text variant="sectionTitle">Credit cards & debt</Text>
                  <Text variant="caption" tone="tertiary">
                    {snapshot.liabilityAccounts.length} active
                  </Text>
                </View>
                <Surface level="surface1" radius="md" style={styles.groupSurface}>
                  {snapshot.liabilityAccounts.map((item, idx) =>
                    renderLiabilityCard(item, idx === snapshot.liabilityAccounts.length - 1),
                  )}
                </Surface>
              </View>
            ) : null}

            {/* Collapsible archived accounts section */}
            {snapshot.archivedAccounts.length > 0 ? (
              <View style={styles.section}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Archived accounts (${snapshot.archivedAccounts.length})`}
                  onPress={() => setArchivedExpanded((prev) => !prev)}
                  style={({ pressed }) => [
                    styles.archivedToggle,
                    pressed ? styles.rowPressed : undefined,
                  ]}
                >
                  <View style={styles.archivedToggleLeft}>
                    <Archive color={colors.text.tertiary} size={17} strokeWidth={1.75} />
                    <Text variant="bodyMedium" tone="secondary">
                      Archived accounts ({snapshot.archivedAccounts.length})
                    </Text>
                  </View>
                  {archivedExpanded ? (
                    <ChevronUp color={colors.text.tertiary} size={18} strokeWidth={1.75} />
                  ) : (
                    <ChevronDown color={colors.text.tertiary} size={18} strokeWidth={1.75} />
                  )}
                </Pressable>

                {archivedExpanded ? (
                  <Surface level="surface1" radius="md" style={styles.groupSurface}>
                    {snapshot.archivedAccounts.map((item, idx) =>
                      renderAssetRow(item, idx === snapshot.archivedAccounts.length - 1, true),
                    )}
                  </Surface>
                ) : null}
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
  root: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
  },
  centerState: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[3],
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing[4],
    paddingTop: spacing[2],
    paddingBottom: spacing[2],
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
    backgroundColor: colors.accent.action,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addIconBtnPressed: {
    backgroundColor: colors.accent.actionPressed,
  },
  scrollContent: {
    paddingHorizontal: spacing[4],
    paddingBottom: spacing[8],
    gap: spacing[5],
  },
  heroBlock: {
    gap: spacing[1],
    paddingVertical: spacing[1],
  },
  heroSplitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[4],
    marginTop: spacing[2],
  },
  heroSplitItem: {
    gap: 2,
  },
  heroSplitDivider: {
    width: StyleSheet.hairlineWidth,
    height: 28,
    backgroundColor: colors.border.hairline,
  },
  actionRow: {
    flexDirection: 'row',
    gap: spacing[3],
  },
  primaryPill: {
    flex: 1,
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.action,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryPillPressed: {
    backgroundColor: colors.accent.actionPressed,
  },
  pillDisabled: {
    backgroundColor: colors.bg.surface1,
    opacity: 0.6,
  },
  secondaryPill: {
    flex: 1,
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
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
  groupSurface: {
    overflow: 'hidden',
  },
  accountRow: {
    minHeight: layout.minTouchTarget + 12,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  liabilityRow: {
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[4],
    gap: spacing[3],
  },
  liabilityHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  rowPressed: {
    backgroundColor: colors.bg.surface2,
  },
  iconBox: {
    width: 40,
    height: 40,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  liabilityIconBox: {
    backgroundColor: colors.semantic.warningSubtle,
  },
  middle: {
    flex: 1,
    gap: 2,
  },
  trailing: {
    alignItems: 'flex-end',
    gap: 2,
  },
  mutedAmount: {
    color: colors.text.secondary,
  },
  utilizationBlock: {
    gap: 6,
  },
  progressTrack: {
    height: 5,
    borderRadius: radii.xs,
    backgroundColor: colors.bg.surface4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radii.xs,
  },
  utilizationMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing[2],
  },
  cardFooterRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  payCardPill: {
    minHeight: 36,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  payCardPillPressed: {
    opacity: 0.75,
  },
  archivedToggle: {
    minHeight: layout.minTouchTarget,
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.md,
    paddingHorizontal: spacing[4],
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  archivedToggleLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  emptyCard: {
    gap: spacing[3],
  },
  emptyActions: {
    gap: spacing[2],
    marginTop: spacing[1],
  },
  });
}
