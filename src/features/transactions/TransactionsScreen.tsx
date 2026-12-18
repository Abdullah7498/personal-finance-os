import { useThemedStyles } from "@/ui/theme";
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Eye, EyeOff, Plus, Search, SlidersHorizontal, X } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Uuid } from '@/core/ids';
import { filterStoredTransactions, type TransactionTypeFilter } from '@/data/localRuntime';
import type { StoredTransaction } from '@/data/repositories';
import { deriveCashFlowSummary } from '@/domain/transactions';
import { TransactionRow } from '@/features/finance/components/TransactionRow';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatMoneyForDisplay,
  formatMonthYearLabel,
  formatSectionDateLabel,
} from '@/features/finance/formatters';
import { Button, MoneyText, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

const TYPE_FILTERS: readonly { readonly key: TransactionTypeFilter; readonly label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'expense', label: 'Expenses' },
  { key: 'income', label: 'Income' },
  { key: 'transfer', label: 'Transfers' },
  { key: 'refund', label: 'Refunds' },
  { key: 'opening_balance', label: 'Opening' },
];

interface DateSection {
  readonly title: string;
  readonly localDate: string;
  readonly data: readonly StoredTransaction[];
  readonly dayExpenseMinor: bigint;
  readonly dayIncomeMinor: bigint;
}

export function TransactionsScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const params = useLocalSearchParams<{
    accountId?: string;
    categoryId?: string;
    type?: string;
    monthKey?: string;
  }>();
  const { status, snapshot, privacyHidden, togglePrivacy, loadDemoData } = useFinance();

  const routeAccountId =
    typeof params.accountId === 'string' && params.accountId.length > 0
      ? (params.accountId as Uuid)
      : null;
  const routeCategoryId =
    typeof params.categoryId === 'string' && params.categoryId.length > 0
      ? (params.categoryId as Uuid)
      : null;
  const routeType: TransactionTypeFilter =
    typeof params.type === 'string' &&
    TYPE_FILTERS.some((f) => f.key === (params.type as TransactionTypeFilter))
      ? (params.type as TransactionTypeFilter)
      : 'all';
  const routeMonthKey =
    typeof params.monthKey === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.monthKey)
      ? params.monthKey
      : null;

  const routeFilterKey = `${routeAccountId ?? ''}|${routeCategoryId ?? ''}|${routeType}|${routeMonthKey ?? ''}`;

  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [filterOverrides, setFilterOverrides] = useState<{
    readonly forRouteKey: string;
    readonly type: TransactionTypeFilter;
    readonly accountId: Uuid | null;
    readonly categoryId: Uuid | null;
    readonly monthKey: string | null;
    readonly showAdvanced: boolean;
  }>({
    forRouteKey: routeFilterKey,
    type: routeType,
    accountId: routeAccountId,
    categoryId: routeCategoryId,
    monthKey: routeMonthKey,
    showAdvanced: routeAccountId !== null || routeCategoryId !== null,
  });

  const activeOverrides =
    filterOverrides.forRouteKey === routeFilterKey
      ? filterOverrides
      : {
          forRouteKey: routeFilterKey,
          type: routeType,
          accountId: routeAccountId,
          categoryId: routeCategoryId,
          monthKey: routeMonthKey,
          showAdvanced: routeAccountId !== null || routeCategoryId !== null,
        };

  const typeFilter = activeOverrides.type;
  const accountFilter = activeOverrides.accountId;
  const categoryFilter = activeOverrides.categoryId;
  const monthFilter = activeOverrides.monthKey;
  const showAdvancedFilters = activeOverrides.showAdvanced;

  const setTypeFilter = (next: TransactionTypeFilter) => {
    setFilterOverrides({ ...activeOverrides, type: next });
  };
  const setAccountFilter = (next: Uuid | null) => {
    setFilterOverrides({ ...activeOverrides, accountId: next });
  };
  const setCategoryFilter = (next: Uuid | null) => {
    setFilterOverrides({ ...activeOverrides, categoryId: next });
  };
  const setMonthFilter = (next: string | null) => {
    setFilterOverrides({ ...activeOverrides, monthKey: next });
  };
  const toggleAdvancedFilters = () => {
    setFilterOverrides({ ...activeOverrides, showAdvanced: !activeOverrides.showAdvanced });
  };

  const filtered = useMemo(() => {
    if (!snapshot) return [];
    return filterStoredTransactions(
      snapshot.transactions,
      {
        query,
        type: typeFilter,
        accountId: accountFilter,
        categoryId: categoryFilter,
        monthKey: monthFilter,
        includeVoid: true,
      },
      snapshot.accountsById,
      snapshot.categoriesById,
    );
  }, [snapshot, query, typeFilter, accountFilter, categoryFilter, monthFilter]);

  const filteredSummary = useMemo(() => {
    if (!snapshot) return null;
    return deriveCashFlowSummary(
      filtered.map((s) => s.aggregate),
      snapshot.ledger.reportingCurrency,
    );
  }, [filtered, snapshot]);

  const sections = useMemo<DateSection[]>(() => {
    const byDate = new Map<string, StoredTransaction[]>();
    for (const item of filtered) {
      const date = item.aggregate.localDate;
      const list = byDate.get(date);
      if (list) {
        list.push(item);
      } else {
        byDate.set(date, [item]);
      }
    }

    const result: DateSection[] = [];
    for (const [localDate, items] of byDate.entries()) {
      const daySummary = snapshot
        ? deriveCashFlowSummary(
            items.map((i) => i.aggregate),
            snapshot.ledger.reportingCurrency,
          )
        : null;
      result.push({
        localDate,
        title: formatSectionDateLabel(localDate),
        data: items,
        dayExpenseMinor: daySummary?.totalExpense.amountMinor ?? 0n,
        dayIncomeMinor: daySummary?.totalIncome.amountMinor ?? 0n,
      });
    }
    return result;
  }, [filtered, snapshot]);

  const hasActiveFilters =
    query.trim().length > 0 ||
    typeFilter !== 'all' ||
    accountFilter !== null ||
    categoryFilter !== null ||
    monthFilter !== null;

  const clearAllFilters = () => {
    setQuery('');
    setFilterOverrides({
      forRouteKey: routeFilterKey,
      type: 'all',
      accountId: null,
      categoryId: null,
      monthKey: null,
      showAdvanced: activeOverrides.showAdvanced,
    });
  };

  if (status === 'loading' || !snapshot || !filteredSummary) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Loading activity
        </Text>
      </SafeAreaView>
    );
  }

  const hasAccounts = snapshot.accounts.length > 0;
  const inDisplay = formatMoneyForDisplay(filteredSummary.totalIncome);
  const outDisplay = formatMoneyForDisplay(filteredSummary.totalExpense);

  const listHeader = (
    <View style={styles.headerBlock}>
      {/* Search bar */}
      <View style={[styles.searchBox, searchFocused ? styles.searchBoxFocused : undefined]}>
        <Search color={colors.text.tertiary} size={18} strokeWidth={1.75} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          placeholder="Search descriptions, categories, accounts"
          placeholderTextColor={colors.text.tertiary}
          selectionColor={colors.accent.primary}
          returnKeyType="search"
          accessibilityLabel="Search transactions"
          style={styles.searchInput}
        />
        {query.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            onPress={() => setQuery('')}
            style={styles.clearSearchBtn}
          >
            <X color={colors.text.secondary} size={16} strokeWidth={2} />
          </Pressable>
        ) : null}
      </View>

      {/* Type filter pills + filter drawer toggle */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.chipRow}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Toggle account and category filters"
          onPress={toggleAdvancedFilters}
          style={[
            styles.chip,
            showAdvancedFilters || accountFilter !== null || categoryFilter !== null
              ? styles.chipActive
              : undefined,
          ]}
        >
          <SlidersHorizontal
            color={
              showAdvancedFilters || accountFilter !== null || categoryFilter !== null
                ? colors.accent.primary
                : colors.text.secondary
            }
            size={14}
            strokeWidth={2}
          />
          <Text
            variant="caption"
            tone={
              showAdvancedFilters || accountFilter !== null || categoryFilter !== null
                ? 'accent'
                : 'secondary'
            }
          >
            Filters
          </Text>
        </Pressable>

        {TYPE_FILTERS.map((f) => {
          const active = typeFilter === f.key;
          return (
            <Pressable
              key={f.key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setTypeFilter(f.key)}
              style={[styles.chip, active ? styles.chipActive : undefined]}
            >
              <Text variant="caption" tone={active ? 'accent' : 'secondary'}>
                {f.label}
              </Text>
            </Pressable>
          );
        })}

        {monthFilter ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear ${formatMonthYearLabel(monthFilter)} filter`}
            onPress={() => setMonthFilter(null)}
            style={[styles.chip, styles.chipActive]}
          >
            <Text variant="caption" tone="accent">
              {formatMonthYearLabel(monthFilter)}
            </Text>
            <X color={colors.accent.primary} size={13} strokeWidth={2} />
          </Pressable>
        ) : null}

        {hasActiveFilters ? (
          <Pressable accessibilityRole="button" onPress={clearAllFilters} style={styles.clearChip}>
            <Text variant="caption" tone="danger">
              Reset
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>

      {/* Expandable Account & Category filter rows */}
      {showAdvancedFilters ? (
        <Surface level="surface1" radius="md" padding={4} style={styles.advancedPanel}>
          {snapshot.accounts.length > 0 ? (
            <View style={styles.filterGroup}>
              <Text variant="caption" tone="tertiary">
                Account
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setAccountFilter(null)}
                  style={[styles.chip, accountFilter === null ? styles.chipActive : undefined]}
                >
                  <Text variant="caption" tone={accountFilter === null ? 'accent' : 'secondary'}>
                    All accounts
                  </Text>
                </Pressable>
                {snapshot.accounts.map(({ account }) => {
                  const active = accountFilter === account.id;
                  return (
                    <Pressable
                      key={account.id}
                      accessibilityRole="button"
                      onPress={() => setAccountFilter(active ? null : account.id)}
                      style={[styles.chip, active ? styles.chipActive : undefined]}
                    >
                      <Text variant="caption" tone={active ? 'accent' : 'secondary'}>
                        {account.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          <View style={styles.filterGroup}>
            <Text variant="caption" tone="tertiary">
              Category
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => setCategoryFilter(null)}
                style={[styles.chip, categoryFilter === null ? styles.chipActive : undefined]}
              >
                <Text variant="caption" tone={categoryFilter === null ? 'accent' : 'secondary'}>
                  All categories
                </Text>
              </Pressable>
              {snapshot.categories.map((cat) => {
                const active = categoryFilter === cat.id;
                return (
                  <Pressable
                    key={cat.id}
                    accessibilityRole="button"
                    onPress={() => setCategoryFilter(active ? null : cat.id)}
                    style={[styles.chip, active ? styles.chipActive : undefined]}
                  >
                    <Text variant="caption" tone={active ? 'accent' : 'secondary'}>
                      {cat.name}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </Surface>
      ) : null}

      {/* Compact filtered totals bar */}
      {snapshot.transactions.length > 0 ? (
        <Surface level="surface1" radius="md" padding={4} style={styles.summaryStrip}>
          <View style={styles.summaryTopRow}>
            <Text variant="caption" tone="secondary">
              {filtered.length} {filtered.length === 1 ? 'entry' : 'entries'}
            </Text>
            {filteredSummary.excludedTransferCount > 0 ? (
              <Text variant="caption" style={styles.transferTag}>
                {filteredSummary.excludedTransferCount} transfer
                {filteredSummary.excludedTransferCount === 1 ? '' : 's'} excluded from totals
              </Text>
            ) : null}
          </View>
          <View style={styles.summaryMetrics}>
            <View style={styles.summaryCol}>
              <Text variant="caption" tone="tertiary">
                In
              </Text>
              <MoneyText
                variant="subhead"
                kind={inDisplay.isPositive ? 'income' : 'neutral'}
                currencyLabel={inDisplay.currencyLabel}
                majorFormatted={inDisplay.majorFormatted}
                minorFormatted={inDisplay.minorFormatted}
                privacyHidden={privacyHidden}
              />
            </View>
            <View style={styles.summaryCol}>
              <Text variant="caption" tone="tertiary">
                Out
              </Text>
              <MoneyText
                variant="subhead"
                kind={outDisplay.isPositive ? 'expense' : 'neutral'}
                currencyLabel={outDisplay.currencyLabel}
                majorFormatted={outDisplay.majorFormatted}
                minorFormatted={outDisplay.minorFormatted}
                privacyHidden={privacyHidden}
              />
            </View>
          </View>
        </Surface>
      ) : null}
    </View>
  );

  return (
    <SafeAreaView style={styles.root} edges={['top']}>
      {/* Screen header */}
      <View style={styles.topBar}>
        <Text variant="screenTitle">Activity</Text>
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
            accessibilityLabel="Add transaction"
            onPress={() => router.push(hasAccounts ? '/transaction/new' : '/account/new')}
            style={({ pressed }) => [
              styles.addIconBtn,
              pressed ? styles.addIconBtnPressed : undefined,
            ]}
          >
            <Plus color={colors.text.onAccent} size={20} strokeWidth={2.25} />
          </Pressable>
        </View>
      </View>

      <SectionList
        sections={sections}
        keyExtractor={(item) => item.aggregate.id}
        ListHeaderComponent={listHeader}
        stickySectionHeadersEnabled={false}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContent}
        renderSectionHeader={({ section }) => {
          const daySpendDisplay =
            section.dayExpenseMinor > 0n
              ? formatMoneyForDisplay({
                  amountMinor: section.dayExpenseMinor,
                  currency: snapshot.ledger.reportingCurrency,
                })
              : null;

          return (
            <View style={styles.dateHeader}>
              <Text variant="subhead" tone="secondary">
                {section.title}
              </Text>
              {daySpendDisplay ? (
                <MoneyText
                  variant="subhead"
                  kind="expense"
                  currencyLabel={daySpendDisplay.currencyLabel}
                  majorFormatted={daySpendDisplay.majorFormatted}
                  minorFormatted={daySpendDisplay.minorFormatted}
                  privacyHidden={privacyHidden}
                />
              ) : null}
            </View>
          );
        }}
        renderItem={({ item, index, section }) => {
          const isFirst = index === 0;
          const isLast = index === section.data.length - 1;
          return (
            <View
              style={[
                styles.sectionItemSurface,
                isFirst ? styles.sectionItemFirst : undefined,
                isLast ? styles.sectionItemLast : undefined,
              ]}
            >
              <TransactionRow
                stored={item}
                accountsById={snapshot.accountsById}
                categoriesById={snapshot.categoriesById}
                privacyHidden={privacyHidden}
                hasReceipt={snapshot.receiptsByTransactionId.has(item.aggregate.id)}
                showDivider={!isLast}
                onPress={(txId) => router.push(`/transaction/${txId}`)}
              />
            </View>
          );
        }}
        ListEmptyComponent={
          <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
            {monthFilter ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Clear ${formatMonthYearLabel(monthFilter)} filter`}
                onPress={() => setMonthFilter(null)}
                style={[styles.chip, styles.chipActive]}
              >
                <Text variant="caption" tone="accent">
                  {formatMonthYearLabel(monthFilter)}
                </Text>
                <X color={colors.accent.primary} size={13} strokeWidth={2} />
              </Pressable>
            ) : null}

            {hasActiveFilters ? (
              <>
                <Text variant="sectionTitle">No matching transactions</Text>
                <Text variant="subhead" tone="secondary">
                  Try clearing your search or switching filters to view all ledger activity.
                </Text>
                <Button label="Clear filters" variant="secondary" onPress={clearAllFilters} />
              </>
            ) : (
              <>
                <Text variant="sectionTitle">No activity yet</Text>
                <Text variant="subhead" tone="secondary">
                  {hasAccounts
                    ? 'Add an expense, income, or transfer to start tracking your ledger.'
                    : 'Add an account first, or load sample data to inspect real transactions.'}
                </Text>
                <View style={styles.emptyActions}>
                  <Button
                    label={hasAccounts ? 'Add transaction' : 'Add first account'}
                    variant="primary"
                    onPress={() => router.push(hasAccounts ? '/transaction/new' : '/account/new')}
                    fullWidth
                  />
                  {!snapshot.demoDataLoaded ? (
                    <Button
                      label="Load sample data"
                      variant="secondary"
                      onPress={loadDemoData}
                      fullWidth
                    />
                  ) : null}
                </View>
              </>
            )}
          </Surface>
        }
      />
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
  listContent: {
    paddingHorizontal: spacing[4],
    paddingBottom: spacing[8],
  },
  headerBlock: {
    gap: spacing[3],
    marginBottom: spacing[2],
  },
  searchBox: {
    minHeight: layout.minTouchTarget,
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: 'transparent',
    paddingHorizontal: spacing[3],
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  searchBoxFocused: {
    borderColor: colors.border.focus,
  },
  searchInput: {
    flex: 1,
    ...typography.body,
    color: colors.text.primary,
    paddingVertical: spacing[2],
  },
  clearSearchBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipRow: {
    gap: spacing[2],
    paddingVertical: 2,
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  chipActive: {
    backgroundColor: colors.accent.subtle,
  },
  clearChip: {
    minHeight: 36,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.semantic.dangerSubtle,
    justifyContent: 'center',
  },
  advancedPanel: {
    gap: spacing[3],
  },
  filterGroup: {
    gap: spacing[2],
  },
  summaryStrip: {
    gap: spacing[2],
  },
  summaryTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[2],
  },
  transferTag: {
    color: colors.semantic.transfer,
  },
  summaryMetrics: {
    flexDirection: 'row',
    gap: spacing[6],
  },
  summaryCol: {
    gap: 2,
  },
  dateHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing[1],
    paddingTop: spacing[5],
    paddingBottom: spacing[2],
  },
  sectionItemSurface: {
    backgroundColor: colors.bg.surface1,
    overflow: 'hidden',
  },
  sectionItemFirst: {
    borderTopLeftRadius: radii.md,
    borderTopRightRadius: radii.md,
  },
  sectionItemLast: {
    borderBottomLeftRadius: radii.md,
    borderBottomRightRadius: radii.md,
  },
  emptyCard: {
    marginTop: spacing[4],
    gap: spacing[3],
  },
  emptyActions: {
    gap: spacing[2],
    marginTop: spacing[1],
  },
  });
}
