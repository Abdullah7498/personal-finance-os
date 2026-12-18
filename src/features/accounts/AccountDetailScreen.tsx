import { useThemedStyles } from "@/ui/theme";
import { useLocalSearchParams, useRouter } from 'expo-router';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowLeftRight,
  CreditCard,
  Pencil,
  Plus,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Switch, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Uuid } from '@/core/ids';
import { createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import { TransactionRow } from '@/features/finance/components/TransactionRow';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatAccountKindLabel,
  formatMoneyForDisplay,
  resolveAccountIcon,
} from '@/features/finance/formatters';
import type { AccountKind } from '@/domain/transactions';
import {
  Button,
  Divider,
  KeyboardAwareScrollView,
  MoneyText,
  Surface,
  Text,
} from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

function AccountHeroIcon({ kind, isCreditCard }: { kind: AccountKind; isCreditCard: boolean }) {
  if (isCreditCard) {
    return <CreditCard color={colors.semantic.warning} size={22} strokeWidth={1.75} />;
  }
  return React.createElement(resolveAccountIcon(kind), {
    color: colors.accent.primary,
    size: 22,
    strokeWidth: 1.75,
  });
}

function parseOptionalDay(raw: string, label: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d{1,2}$/.test(trimmed)) {
    throw new RangeError(`${label} must be a whole day between 1 and 28.`);
  }
  const day = parseInt(trimmed, 10);
  if (day < 1 || day > 28) {
    throw new RangeError(`${label} must be between 1 and 28.`);
  }
  return day;
}

export function AccountDetailScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string }>();
  const { snapshot, privacyHidden, updateAccount, archiveAccount, unarchiveAccount } = useFinance();

  const accountId = typeof params.id === 'string' ? (params.id as Uuid) : null;

  const accountItem = useMemo(() => {
    if (!snapshot || !accountId) return null;
    return (
      snapshot.accounts.find((a) => a.account.id === accountId) ??
      snapshot.archivedAccounts.find((a) => a.account.id === accountId) ??
      null
    );
  }, [snapshot, accountId]);

  const accountTransactions = useMemo(() => {
    if (!snapshot || !accountId) return [];
    return snapshot.transactions
      .filter((t) => t.aggregate.lines.some((l) => l.accountId === accountId))
      .slice(0, 8);
  }, [snapshot, accountId]);

  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState('');
  const [editInstitution, setEditInstitution] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editIncludeInNetWorth, setEditIncludeInNetWorth] = useState(true);
  const [editCreditLimit, setEditCreditLimit] = useState('');
  const [editBillingDay, setEditBillingDay] = useState('');
  const [editDueDay, setEditDueDay] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  if (!snapshot || !accountItem) {
    return (
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            onPress={() => router.back()}
            style={styles.iconBtn}
          >
            <ArrowLeft color={colors.text.primary} size={20} strokeWidth={1.75} />
          </Pressable>
          <Text variant="sectionTitle">Account</Text>
          <View style={styles.topBarSpacer} />
        </View>
        <View style={styles.missingWrap}>
          <Surface level="surface1" radius="md" padding={5} style={styles.missingCard}>
            <Text variant="sectionTitle">Account not found</Text>
            <Text variant="subhead" tone="secondary">
              This account is no longer in your local ledger.
            </Text>
            <Button label="Go back" variant="secondary" onPress={() => router.back()} />
          </Surface>
        </View>
      </SafeAreaView>
    );
  }

  const { account, balance, reportingBalance, creditCard } = accountItem;
  const isArchived = account.archivedAt !== null;
  const isCreditCard = account.kind === 'credit_card' && creditCard !== null;
  const isForeign = account.currency !== snapshot.ledger.reportingCurrency;
  const canTransfer = !isArchived && snapshot.accounts.length >= 2;

  const startEditing = () => {
    setEditName(account.name);
    setEditInstitution(account.institution ?? '');
    setEditNotes(account.notes ?? '');
    setEditIncludeInNetWorth(account.includeInNetWorth);
    if (account.kind === 'credit_card' && account.creditLimitMinor !== null) {
      const parts = formatMoneyParts(createMoney(account.creditLimitMinor, account.currency), {
        currencyDisplay: 'none',
        grouping: 'intl',
        hideZeroMinor: true,
      });
      setEditCreditLimit(parts.formatted.replace(/,/g, ''));
    } else {
      setEditCreditLimit('');
    }
    setEditBillingDay(account.billingCycleDay !== null ? String(account.billingCycleDay) : '');
    setEditDueDay(account.paymentDueDay !== null ? String(account.paymentDueDay) : '');
    setFormError(null);
    setEditing(true);
  };

  const handleSaveEdit = () => {
    setFormError(null);
    const trimmedName = editName.trim();
    if (trimmedName.length < 1 || trimmedName.length > 60) {
      setFormError('Enter an account name (1 to 60 characters).');
      return;
    }

    try {
      let nextCreditLimit: bigint | null | undefined;
      let nextBillingDay: number | null | undefined;
      let nextDueDay: number | null | undefined;

      if (account.kind === 'credit_card') {
        if (editCreditLimit.trim().length > 0) {
          const parsedLimit = parseMoneyInput(editCreditLimit, account.currency);
          if (parsedLimit.amountMinor < 0n) {
            setFormError('Credit limit cannot be negative.');
            return;
          }
          nextCreditLimit = parsedLimit.amountMinor;
        } else {
          nextCreditLimit = null;
        }
        nextBillingDay = parseOptionalDay(editBillingDay, 'Statement day');
        nextDueDay = parseOptionalDay(editDueDay, 'Payment due day');
      }

      updateAccount(account.id, {
        name: trimmedName,
        institution: editInstitution.trim() || null,
        notes: editNotes.trim() || null,
        includeInNetWorth: editIncludeInNetWorth,
        ...(account.kind === 'credit_card'
          ? {
              creditLimitMinor: nextCreditLimit,
              billingCycleDay: nextBillingDay,
              paymentDueDay: nextDueDay,
            }
          : {}),
      });
      setEditing(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save changes.');
    }
  };

  const handleArchiveToggle = () => {
    if (isArchived) {
      unarchiveAccount(account.id);
      return;
    }
    Alert.alert(
      'Archive account',
      'Archived accounts are hidden from active net worth and quick pickers. All historical transactions remain preserved and you can restore the account anytime.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Archive',
          style: 'destructive',
          onPress: () => {
            archiveAccount(account.id);
          },
        },
      ],
    );
  };

  const heroMoney = isCreditCard
    ? creditCard.creditBalance.amountMinor > 0n
      ? creditCard.creditBalance
      : creditCard.amountOwed
    : balance.totalBalance;
  const heroDisplay = formatMoneyForDisplay(heroMoney);
  const repFormatted = isForeign
    ? formatMoneyParts(createMoney(reportingBalance.amountMinor, reportingBalance.currency))
        .formatted
    : null;

  const pct =
    isCreditCard && creditCard.utilizationPercent !== null
      ? Number(creditCard.utilizationPercent)
      : null;
  const utilColor =
    isCreditCard && creditCard.isOverLimit
      ? colors.semantic.danger
      : pct !== null && pct >= 70
        ? colors.semantic.warning
        : colors.accent.primary;

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
        >
          <ArrowLeft color={colors.text.primary} size={20} strokeWidth={1.75} />
        </Pressable>

        <Text variant="sectionTitle" numberOfLines={1} style={styles.topBarTitle}>
          {editing ? 'Edit account' : account.name}
        </Text>

        {editing ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel editing"
            onPress={() => {
              setEditing(false);
              setFormError(null);
            }}
            style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
          >
            <X color={colors.text.primary} size={20} strokeWidth={1.75} />
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Edit account"
            onPress={startEditing}
            style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
          >
            <Pencil color={colors.text.primary} size={18} strokeWidth={1.75} />
          </Pressable>
        )}
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Hero */}
        <View style={styles.heroBlock}>
          <View style={[styles.heroIconWrap, isCreditCard ? styles.creditIconBg : undefined]}>
            <AccountHeroIcon kind={account.kind} isCreditCard={isCreditCard} />
          </View>
          <Text variant="subhead" tone="secondary">
            {isCreditCard
              ? creditCard.creditBalance.amountMinor > 0n
                ? 'Credit balance'
                : 'Balance owed'
              : 'Current balance'}
          </Text>
          <MoneyText
            variant="balanceHero"
            kind={
              isCreditCard
                ? creditCard.creditBalance.amountMinor > 0n
                  ? 'income'
                  : 'neutral'
                : heroDisplay.isNegative
                  ? 'expense'
                  : 'neutral'
            }
            currencyLabel={heroDisplay.currencyLabel}
            majorFormatted={heroDisplay.majorFormatted}
            minorFormatted={heroDisplay.minorFormatted}
            privacyHidden={privacyHidden}
          />
          {repFormatted && !privacyHidden ? (
            <Text variant="subhead" tone="tertiary">
              Reporting value {repFormatted}
            </Text>
          ) : null}

          <View style={styles.badgeRow}>
            <View style={styles.badge}>
              <Text variant="caption" tone="secondary">
                {formatAccountKindLabel(account.kind)}
              </Text>
            </View>
            <View style={styles.badge}>
              <Text variant="caption" tone="secondary">
                {account.currency}
              </Text>
            </View>
            {isArchived ? (
              <View style={[styles.badge, styles.archivedBadge]}>
                <Text variant="caption" tone="warning">
                  Archived
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {formError ? (
          <Surface level="surface2" radius="sm" padding={3} style={styles.errorBanner}>
            <Text variant="subhead" tone="danger">
              {formError}
            </Text>
          </Surface>
        ) : null}

        {editing ? (
          <Surface level="surface1" radius="md" padding={4} style={styles.editCard}>
            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Account name
              </Text>
              <TextInput
                value={editName}
                onChangeText={setEditName}
                placeholder="Account name"
                placeholderTextColor={colors.text.tertiary}
                style={styles.textInput}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Institution
              </Text>
              <TextInput
                value={editInstitution}
                onChangeText={setEditInstitution}
                placeholder="Bank or issuer (optional)"
                placeholderTextColor={colors.text.tertiary}
                style={styles.textInput}
              />
            </View>

            {account.kind === 'credit_card' ? (
              <>
                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Credit limit ({account.currency}, optional)
                  </Text>
                  <TextInput
                    value={editCreditLimit}
                    onChangeText={setEditCreditLimit}
                    keyboardType="decimal-pad"
                    placeholder="e.g. 150000"
                    placeholderTextColor={colors.text.tertiary}
                    style={styles.textInput}
                  />
                </View>

                <View style={styles.dayRow}>
                  <View style={styles.dayField}>
                    <Text variant="caption" tone="secondary">
                      Statement day (1–28)
                    </Text>
                    <TextInput
                      value={editBillingDay}
                      onChangeText={setEditBillingDay}
                      keyboardType="number-pad"
                      placeholder="e.g. 5"
                      placeholderTextColor={colors.text.tertiary}
                      style={styles.textInput}
                    />
                  </View>
                  <View style={styles.dayField}>
                    <Text variant="caption" tone="secondary">
                      Due day (1–28)
                    </Text>
                    <TextInput
                      value={editDueDay}
                      onChangeText={setEditDueDay}
                      keyboardType="number-pad"
                      placeholder="e.g. 25"
                      placeholderTextColor={colors.text.tertiary}
                      style={styles.textInput}
                    />
                  </View>
                </View>
              </>
            ) : null}

            <View style={styles.switchRow}>
              <View style={styles.switchLabelWrap}>
                <Text variant="body">Include in net worth</Text>
                <Text variant="caption" tone="tertiary">
                  Counts this account toward your total balance
                </Text>
              </View>
              <Switch
                value={editIncludeInNetWorth}
                onValueChange={setEditIncludeInNetWorth}
                trackColor={{ false: colors.bg.surface4, true: colors.accent.subtle }}
                thumbColor={editIncludeInNetWorth ? colors.accent.primary : colors.text.tertiary}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Notes
              </Text>
              <TextInput
                value={editNotes}
                onChangeText={setEditNotes}
                placeholder="Optional notes"
                placeholderTextColor={colors.text.tertiary}
                multiline
                style={[styles.textInput, styles.multilineInput]}
              />
            </View>

            <Button label="Save changes" variant="primary" onPress={handleSaveEdit} fullWidth />
          </Surface>
        ) : (
          <>
            {/* Quick actions */}
            {!isArchived ? (
              <View style={styles.actionRow}>
                {isCreditCard ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={!canTransfer}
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
                      Pay card
                    </Text>
                  </Pressable>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    disabled={!canTransfer}
                    onPress={() =>
                      router.push({
                        pathname: '/transfer/new',
                        params: { fromAccountId: account.id },
                      })
                    }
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
                )}

                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    router.push({
                      pathname: '/transaction/new',
                      params: { type: 'expense', accountId: account.id },
                    })
                  }
                  style={({ pressed }) => [
                    styles.secondaryPill,
                    pressed ? styles.secondaryPillPressed : undefined,
                  ]}
                >
                  <Plus color={colors.text.primary} size={17} strokeWidth={2} />
                  <Text variant="bodyMedium">{isCreditCard ? 'Add expense' : 'Add entry'}</Text>
                </Pressable>
              </View>
            ) : null}

            {/* Dedicated Credit Card Liability & Utilization Panel */}
            {isCreditCard ? (
              <Surface level="surface1" radius="md" padding={5} style={styles.creditPanel}>
                <View style={styles.creditTotalsRow}>
                  <View style={styles.creditMetricCol}>
                    <Text variant="caption" tone="secondary">
                      Available credit
                    </Text>
                    {creditCard.availableCredit ? (
                      <MoneyText
                        variant="amountRow"
                        kind={creditCard.isOverLimit ? 'expense' : 'income'}
                        currencyLabel={
                          formatMoneyForDisplay(creditCard.availableCredit).currencyLabel
                        }
                        majorFormatted={
                          formatMoneyForDisplay(creditCard.availableCredit).majorFormatted
                        }
                        minorFormatted={
                          formatMoneyForDisplay(creditCard.availableCredit).minorFormatted
                        }
                        privacyHidden={privacyHidden}
                      />
                    ) : (
                      <Text variant="subhead" tone="tertiary">
                        No limit set
                      </Text>
                    )}
                  </View>

                  <View style={styles.creditDivider} />

                  <View style={styles.creditMetricCol}>
                    <Text variant="caption" tone="secondary">
                      Credit limit
                    </Text>
                    {creditCard.creditLimit ? (
                      <MoneyText
                        variant="amountRow"
                        kind="neutral"
                        currencyLabel={formatMoneyForDisplay(creditCard.creditLimit).currencyLabel}
                        majorFormatted={
                          formatMoneyForDisplay(creditCard.creditLimit).majorFormatted
                        }
                        minorFormatted={
                          formatMoneyForDisplay(creditCard.creditLimit).minorFormatted
                        }
                        privacyHidden={privacyHidden}
                      />
                    ) : (
                      <Text variant="subhead" tone="tertiary">
                        Optional
                      </Text>
                    )}
                  </View>
                </View>

                {pct !== null ? (
                  <View style={styles.utilWrap}>
                    <View style={styles.progressTrack}>
                      <View
                        style={[
                          styles.progressFill,
                          {
                            width: `${Math.min(100, Math.max(pct > 0 ? 3 : 0, pct))}%`,
                            backgroundColor: utilColor,
                          },
                        ]}
                      />
                    </View>
                    <View style={styles.utilMetaRow}>
                      <Text variant="caption" tone="secondary">
                        Credit utilization
                      </Text>
                      <Text
                        variant="caption"
                        tone={creditCard.isOverLimit ? 'danger' : 'secondary'}
                      >
                        {pct}%{creditCard.isOverLimit ? ' (Over limit)' : ''}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {account.billingCycleDay !== null || account.paymentDueDay !== null ? (
                  <View style={styles.billingRow}>
                    {account.billingCycleDay !== null ? (
                      <Text variant="caption" tone="tertiary">
                        Statement day {account.billingCycleDay}
                      </Text>
                    ) : null}
                    {account.paymentDueDay !== null ? (
                      <Text variant="caption" tone="tertiary">
                        Payment due day {account.paymentDueDay}
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                <Text variant="caption" tone="tertiary">
                  Card purchases count as expenses immediately. Paying the card from a bank account
                  is recorded as an internal transfer so it is never counted twice.
                </Text>
              </Surface>
            ) : null}

            {/* Account metadata */}
            <Surface level="surface1" radius="md" style={styles.detailCard}>
              <View style={styles.detailRow}>
                <Text variant="subhead" tone="secondary">
                  Institution
                </Text>
                <Text variant="body">{account.institution ?? 'Not specified'}</Text>
              </View>
              <Divider insetLeft={spacing[4]} />
              <View style={styles.detailRow}>
                <Text variant="subhead" tone="secondary">
                  Net worth
                </Text>
                <Text variant="body">
                  {isArchived
                    ? 'Excluded (archived)'
                    : account.includeInNetWorth
                      ? 'Included'
                      : 'Excluded'}
                </Text>
              </View>
              {account.notes ? (
                <>
                  <Divider insetLeft={spacing[4]} />
                  <View style={styles.detailRow}>
                    <Text variant="subhead" tone="secondary">
                      Notes
                    </Text>
                    <Text variant="body" style={styles.detailValue}>
                      {account.notes}
                    </Text>
                  </View>
                </>
              ) : null}
            </Surface>

            {/* Recent account transactions */}
            <View style={styles.section}>
              <View style={styles.sectionHeaderRow}>
                <Text variant="sectionTitle">Recent activity</Text>
                {accountTransactions.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      router.push({
                        pathname: '/(tabs)/activity',
                        params: { accountId: account.id },
                      })
                    }
                    style={styles.textActionBtn}
                  >
                    <Text variant="subhead" tone="accent">
                      See all
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {accountTransactions.length === 0 ? (
                <Surface level="surface1" radius="md" padding={4}>
                  <Text variant="subhead" tone="secondary">
                    No transactions recorded on this account yet.
                  </Text>
                </Surface>
              ) : (
                <Surface level="surface1" radius="md" style={styles.detailCard}>
                  {accountTransactions.map((stored, idx) => (
                    <TransactionRow
                      key={stored.aggregate.id}
                      stored={stored}
                      accountsById={snapshot.accountsById}
                      categoriesById={snapshot.categoriesById}
                      privacyHidden={privacyHidden}
                      hasReceipt={snapshot.receiptsByTransactionId.has(stored.aggregate.id)}
                      showDivider={idx < accountTransactions.length - 1}
                      onPress={(txId) => router.push(`/transaction/${txId}`)}
                    />
                  ))}
                </Surface>
              )}
            </View>

            {/* Archive / Unarchive */}
            <Pressable
              accessibilityRole="button"
              onPress={handleArchiveToggle}
              style={({ pressed }) => [
                isArchived ? styles.restoreBtn : styles.archiveBtn,
                pressed ? styles.actionPressed : undefined,
              ]}
            >
              {isArchived ? (
                <ArchiveRestore color={colors.accent.primary} size={18} strokeWidth={1.75} />
              ) : (
                <Archive color={colors.semantic.danger} size={18} strokeWidth={1.75} />
              )}
              <Text variant="bodyMedium" tone={isArchived ? 'accent' : 'danger'}>
                {isArchived ? 'Restore account' : 'Archive account'}
              </Text>
            </Pressable>
          </>
        )}
      </KeyboardAwareScrollView>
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
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[2],
    gap: spacing[2],
  },
  topBarTitle: {
    flex: 1,
    textAlign: 'center',
  },
  topBarSpacer: {
    width: layout.minTouchTarget,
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
  missingWrap: {
    flex: 1,
    padding: spacing[4],
    justifyContent: 'center',
  },
  missingCard: {
    gap: spacing[3],
  },
  scrollContent: {
    paddingHorizontal: spacing[4],
    paddingBottom: spacing[8],
    gap: spacing[5],
  },
  heroBlock: {
    alignItems: 'center',
    gap: spacing[1],
    paddingVertical: spacing[2],
  },
  heroIconWrap: {
    width: 48,
    height: 48,
    borderRadius: radii.md,
    backgroundColor: colors.bg.surface1,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing[1],
  },
  creditIconBg: {
    backgroundColor: colors.semantic.warningSubtle,
  },
  badgeRow: {
    flexDirection: 'row',
    gap: spacing[2],
    marginTop: spacing[2],
  },
  badge: {
    paddingHorizontal: spacing[3],
    paddingVertical: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
  },
  archivedBadge: {
    backgroundColor: colors.semantic.warningSubtle,
  },
  errorBanner: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.semantic.danger,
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
  creditPanel: {
    gap: spacing[4],
  },
  creditTotalsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[4],
  },
  creditMetricCol: {
    flex: 1,
    gap: spacing[1],
  },
  creditDivider: {
    width: StyleSheet.hairlineWidth,
    height: 32,
    backgroundColor: colors.border.hairline,
  },
  utilWrap: {
    gap: 6,
  },
  progressTrack: {
    height: 6,
    borderRadius: radii.xs,
    backgroundColor: colors.bg.surface4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radii.xs,
  },
  utilMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  billingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: spacing[2],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border.hairline,
  },
  detailCard: {
    overflow: 'hidden',
  },
  detailRow: {
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: spacing[4],
  },
  detailValue: {
    flex: 1,
    textAlign: 'right',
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
  },
  editCard: {
    gap: spacing[4],
  },
  fieldGroup: {
    gap: spacing[2],
  },
  dayRow: {
    flexDirection: 'row',
    gap: spacing[3],
  },
  dayField: {
    flex: 1,
    gap: spacing[2],
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  switchLabelWrap: {
    flex: 1,
    gap: 2,
  },
  textInput: {
    minHeight: layout.minTouchTarget,
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.sm,
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    ...typography.body,
    color: colors.text.primary,
  },
  multilineInput: {
    minHeight: 72,
    textAlignVertical: 'top',
  },
  archiveBtn: {
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.semantic.dangerSubtle,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  restoreBtn: {
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  actionPressed: {
    opacity: 0.78,
  },
  });
}
