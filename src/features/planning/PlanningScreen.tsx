import { useThemedStyles } from "@/ui/theme";
import { useRouter } from 'expo-router';
import {
  ArrowLeftRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Pencil,
  Plus,
  ShieldCheck,
  Target,
  Trash2,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Uuid } from '@/core/ids';
import { createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import {
  deriveSnapshotBudgetSummary,
  deriveSnapshotGoalsOverview,
  deriveSnapshotMonthKeys,
} from '@/data/localRuntime';
import type { BudgetHealthStatus } from '@/domain/planning';
import { shiftMonthKey } from '@/domain/transactions';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatMoneyForDisplay,
  formatMonthHeading,
  formatMonthYearLabel,
  formatSectionDateLabel,
  resolveCategoryIcon,
  resolveChartColor,
} from '@/features/finance/formatters';
import {
  Button,
  Divider,
  KeyboardAwareScrollView,
  MoneyText,
  Surface,
  Text,
} from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

function CategoryIconBadge({
  iconKey,
  color,
}: {
  readonly iconKey: string | null | undefined;
  readonly color: string;
}) {
  const Icon = resolveCategoryIcon(iconKey);
  return React.createElement(Icon, { color, size: 17, strokeWidth: 1.8 });
}

function clampBarPercent(pct: bigint): number {
  if (pct <= 0n) return 0;
  if (pct >= 100n) return 100;
  return Number(pct);
}

function resolveBudgetStatusColor(status: BudgetHealthStatus): string {
  if (status === 'over_budget') return colors.semantic.danger;
  if (status === 'warning') return colors.semantic.warning;
  return colors.accent.primary;
}

function resolveBudgetStatusTone(status: BudgetHealthStatus): 'danger' | 'warning' | 'accent' {
  if (status === 'over_budget') return 'danger';
  if (status === 'warning') return 'warning';
  return 'accent';
}

function formatBudgetStatusLabel(status: BudgetHealthStatus): string {
  if (status === 'over_budget') return 'Over budget';
  if (status === 'warning') return 'Near limit';
  return 'On track';
}

function formatMinorInputDefault(amountMinor: bigint, currency: string): string {
  const parts = formatMoneyParts(createMoney(amountMinor, currency as 'PKR'));
  const rawMajor = parts.majorFormatted.replace(/,/g, '');
  return parts.minorFormatted ? `${rawMajor}.${parts.minorFormatted}` : rawMajor;
}

export function PlanningScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const {
    status,
    errorMessage,
    snapshot,
    privacyHidden,
    togglePrivacy,
    retryOpen,
    loadDemoData,
    setMonthlyOverallBudget,
    upsertCategoryBudget,
    removeCategoryBudget,
  } = useFinance();

  const [activeTab, setActiveTab] = useState<'budgets' | 'goals'>('budgets');
  const [monthOverride, setMonthOverride] = useState<string | null>(null);

  // Inline Overall Monthly Limit editor state
  const [editingOverall, setEditingOverall] = useState(false);
  const [overallInput, setOverallInput] = useState('');
  const [overallError, setOverallError] = useState<string | null>(null);

  // Inline Category Budget editor state
  const [editingCategory, setEditingCategory] = useState<{
    readonly categoryId: Uuid | null;
    readonly existingItemId: Uuid | null;
  } | null>(null);
  const [categoryLimitInput, setCategoryLimitInput] = useState('');
  const [categoryError, setCategoryError] = useState<string | null>(null);

  const selectedMonthKey = monthOverride ?? snapshot?.currentMonthKey ?? '2026-01';

  const selectableMonths = useMemo(
    () => (snapshot ? deriveSnapshotMonthKeys(snapshot) : []),
    [snapshot],
  );

  const budgetSummary = useMemo(() => {
    if (!snapshot) return null;
    return deriveSnapshotBudgetSummary(snapshot, selectedMonthKey);
  }, [snapshot, selectedMonthKey]);

  const goalsOverview = useMemo(() => {
    if (!snapshot) return null;
    return deriveSnapshotGoalsOverview(snapshot);
  }, [snapshot]);

  const expenseCategories = useMemo(
    () => (snapshot ? snapshot.categories.filter((c) => c.kind === 'expense') : []),
    [snapshot],
  );

  if (status === 'loading') {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Loading budgets and goals
        </Text>
      </SafeAreaView>
    );
  }

  if (status === 'error' || !snapshot || !budgetSummary || !goalsOverview) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <Text variant="sectionTitle">Unable to load planning data</Text>
        <Text variant="subhead" tone="secondary" style={styles.centerSubtitle}>
          {errorMessage ?? 'The encrypted local database could not be unlocked.'}
        </Text>
        <Button label="Try again" variant="primary" onPress={retryOpen} />
      </SafeAreaView>
    );
  }

  const reportingCurrency = snapshot.ledger.reportingCurrency;
  const latestMonthKey = selectableMonths[0] ?? snapshot.currentMonthKey;
  const canStepNext = selectedMonthKey < latestMonthKey;
  const isLedgerEmpty = snapshot.accounts.length === 0 && snapshot.transactions.length === 0;

  const openOverallEditor = () => {
    const existingMinor = snapshot.monthlyBudget?.overallLimitMinor ?? null;
    setOverallInput(
      existingMinor !== null ? formatMinorInputDefault(existingMinor, reportingCurrency) : '',
    );
    setOverallError(null);
    setEditingOverall(true);
    setEditingCategory(null);
  };

  const handleSaveOverall = () => {
    setOverallError(null);
    const trimmed = overallInput.trim();
    if (trimmed.length === 0) {
      setOverallError('Enter a monthly budget limit greater than zero.');
      return;
    }
    try {
      const parsed = parseMoneyInput(trimmed, reportingCurrency);
      if (parsed.amountMinor <= 0n) {
        setOverallError('Monthly budget limit must be greater than zero.');
        return;
      }
      setMonthlyOverallBudget(parsed.amountMinor);
      setEditingOverall(false);
    } catch (err) {
      setOverallError(err instanceof Error ? err.message : 'Enter a valid amount.');
    }
  };

  const handleClearOverall = () => {
    setMonthlyOverallBudget(null);
    setEditingOverall(false);
    setOverallError(null);
  };

  const openCategoryEditor = (
    categoryId: Uuid | null,
    existingItemId: Uuid | null,
    existingMinor: bigint | null,
  ) => {
    const defaultCatId = categoryId ?? expenseCategories[0]?.id ?? null;
    setEditingCategory({ categoryId: defaultCatId, existingItemId });
    setCategoryLimitInput(
      existingMinor !== null ? formatMinorInputDefault(existingMinor, reportingCurrency) : '',
    );
    setCategoryError(null);
    setEditingOverall(false);
  };

  const handleSaveCategoryBudget = () => {
    if (!editingCategory || !editingCategory.categoryId) {
      setCategoryError('Select an expense category.');
      return;
    }
    setCategoryError(null);
    const trimmed = categoryLimitInput.trim();
    if (trimmed.length === 0) {
      setCategoryError('Enter a category limit greater than zero.');
      return;
    }
    try {
      const parsed = parseMoneyInput(trimmed, reportingCurrency);
      if (parsed.amountMinor <= 0n) {
        setCategoryError('Category limit must be greater than zero.');
        return;
      }
      upsertCategoryBudget(editingCategory.categoryId, parsed.amountMinor);
      setEditingCategory(null);
      setCategoryLimitInput('');
    } catch (err) {
      setCategoryError(err instanceof Error ? err.message : 'Enter a valid amount.');
    }
  };

  const handleRemoveCategoryBudget = (budgetItemId: Uuid, categoryName: string) => {
    Alert.alert(
      'Remove category budget',
      `Remove the monthly limit for ${categoryName}? Your historical transactions remain untouched.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            removeCategoryBudget(budgetItemId);
            if (editingCategory?.existingItemId === budgetItemId) {
              setEditingCategory(null);
            }
          },
        },
      ],
    );
  };

  const handleHeaderAdd = () => {
    if (activeTab === 'goals') {
      router.push('/goal/new');
    } else {
      openCategoryEditor(null, null, null);
    }
  };

  const totalSpentDisplay = formatMoneyForDisplay(budgetSummary.totalSpent);
  const overallLimitFormatted = budgetSummary.overallLimit
    ? formatMoneyParts(budgetSummary.overallLimit).formatted
    : null;
  const allocatedFormatted = formatMoneyParts(budgetSummary.allocatedCategoryTotal).formatted;

  const primaryGoalTotals = goalsOverview.totalsByCurrency[0] ?? null;
  const primaryGoalSavedDisplay = primaryGoalTotals
    ? formatMoneyForDisplay(primaryGoalTotals.savedTotal)
    : null;

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {/* Header */}
      <View style={styles.topBar}>
        <Text variant="screenTitle">Plan</Text>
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
            accessibilityLabel={
              activeTab === 'goals' ? 'Create savings goal' : 'Add category budget'
            }
            onPress={handleHeaderAdd}
            style={({ pressed }) => [
              styles.addIconBtn,
              pressed ? styles.addIconBtnPressed : undefined,
            ]}
          >
            <Plus color={colors.text.onAccent} size={20} strokeWidth={2.25} />
          </Pressable>
        </View>
      </View>

      {/* Top Segmented Switcher: Budgets | Goals */}
      <View style={styles.segmentContainer}>
        <View style={styles.segmentTrack}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: activeTab === 'budgets' }}
            onPress={() => setActiveTab('budgets')}
            style={[
              styles.segmentTab,
              activeTab === 'budgets' ? styles.segmentTabActive : undefined,
            ]}
          >
            <Text variant="bodyMedium" tone={activeTab === 'budgets' ? 'accent' : 'secondary'}>
              Budgets
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: activeTab === 'goals' }}
            onPress={() => setActiveTab('goals')}
            style={[styles.segmentTab, activeTab === 'goals' ? styles.segmentTabActive : undefined]}
          >
            <Text variant="bodyMedium" tone={activeTab === 'goals' ? 'accent' : 'secondary'}>
              Goals
            </Text>
          </Pressable>
        </View>
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {activeTab === 'budgets' ? (
          <>
            {/* Month Stepper */}
            <View style={styles.monthStepper}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Previous month"
                onPress={() => setMonthOverride(shiftMonthKey(selectedMonthKey, -1))}
                style={({ pressed }) => [
                  styles.stepBtn,
                  pressed ? styles.stepBtnPressed : undefined,
                ]}
              >
                <ChevronLeft color={colors.text.secondary} size={18} strokeWidth={2} />
              </Pressable>

              <Text variant="bodyMedium">{formatMonthYearLabel(selectedMonthKey)}</Text>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Next month"
                disabled={!canStepNext}
                onPress={() => {
                  if (canStepNext) {
                    setMonthOverride(shiftMonthKey(selectedMonthKey, 1));
                  }
                }}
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

            {/* Inline Monthly Overall Limit Editor */}
            {editingOverall ? (
              <Surface level="surface2" radius="md" padding={5} style={styles.editorCard}>
                <Text variant="sectionTitle">Monthly overall limit</Text>
                <Text variant="caption" tone="secondary">
                  Total net spending cap across all expense categories in {reportingCurrency}.
                </Text>
                <TextInput
                  value={overallInput}
                  onChangeText={setOverallInput}
                  keyboardType="decimal-pad"
                  placeholder={`e.g. 140000 (${reportingCurrency})`}
                  placeholderTextColor={colors.text.tertiary}
                  selectionColor={colors.accent.primary}
                  accessibilityLabel="Monthly overall budget limit"
                  style={styles.textInput}
                />
                {overallError ? (
                  <Text variant="caption" tone="danger">
                    {overallError}
                  </Text>
                ) : null}
                <View style={styles.editorActions}>
                  <Button label="Save limit" variant="primary" onPress={handleSaveOverall} />
                  {snapshot.monthlyBudget?.overallLimitMinor !== null &&
                  snapshot.monthlyBudget?.overallLimitMinor !== undefined ? (
                    <Button label="Remove" variant="secondary" onPress={handleClearOverall} />
                  ) : null}
                  <Button
                    label="Cancel"
                    variant="secondary"
                    onPress={() => setEditingOverall(false)}
                  />
                </View>
              </Surface>
            ) : null}

            {/* Inline Category Budget Editor */}
            {editingCategory ? (
              <Surface level="surface2" radius="md" padding={5} style={styles.editorCard}>
                <Text variant="sectionTitle">
                  {editingCategory.existingItemId ? 'Edit category budget' : 'Add category budget'}
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.chipRow}
                >
                  {expenseCategories.map((cat) => {
                    const selected = editingCategory.categoryId === cat.id;
                    return (
                      <Pressable
                        key={cat.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => {
                          const existing = snapshot.budgetItems.find(
                            (b) => b.categoryId === cat.id,
                          );
                          setEditingCategory({
                            categoryId: cat.id,
                            existingItemId: existing?.id ?? null,
                          });
                          if (existing) {
                            setCategoryLimitInput(
                              formatMinorInputDefault(existing.amountMinor, reportingCurrency),
                            );
                          }
                        }}
                        style={[styles.chip, selected ? styles.chipActive : undefined]}
                      >
                        <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                          {cat.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>

                <TextInput
                  value={categoryLimitInput}
                  onChangeText={setCategoryLimitInput}
                  keyboardType="decimal-pad"
                  placeholder={`Monthly limit in ${reportingCurrency}`}
                  placeholderTextColor={colors.text.tertiary}
                  selectionColor={colors.accent.primary}
                  accessibilityLabel="Category budget limit"
                  style={styles.textInput}
                />
                {categoryError ? (
                  <Text variant="caption" tone="danger">
                    {categoryError}
                  </Text>
                ) : null}

                <View style={styles.editorActions}>
                  <Button
                    label="Save budget"
                    variant="primary"
                    onPress={handleSaveCategoryBudget}
                  />
                  {editingCategory.existingItemId ? (
                    <Button
                      label="Remove"
                      variant="secondary"
                      onPress={() => {
                        const cat = editingCategory.categoryId
                          ? snapshot.categoriesById.get(editingCategory.categoryId)
                          : null;
                        handleRemoveCategoryBudget(
                          editingCategory.existingItemId!,
                          cat?.name ?? 'this category',
                        );
                      }}
                    />
                  ) : null}
                  <Button
                    label="Cancel"
                    variant="secondary"
                    onPress={() => setEditingCategory(null)}
                  />
                </View>
              </Surface>
            ) : null}

            {/* Genuine Empty Budget State */}
            {!budgetSummary.hasAnyBudgetConfigured && !editingOverall && !editingCategory ? (
              <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
                <Text variant="sectionTitle">Plan your monthly spending</Text>
                <Text variant="subhead" tone="secondary">
                  Set an overall monthly cap or per-category budgets. Progress updates live from
                  your encrypted SQLite ledger—excluding internal transfers and offsetting refunds.
                </Text>
                <View style={styles.emptyActions}>
                  <Button
                    label="Set monthly limit"
                    variant="primary"
                    onPress={openOverallEditor}
                    fullWidth
                  />
                  <Button
                    label="Add category budget"
                    variant="secondary"
                    onPress={() => openCategoryEditor(null, null, null)}
                    fullWidth
                  />
                  {isLedgerEmpty ? (
                    <Button
                      label="Load sample data"
                      variant="secondary"
                      onPress={loadDemoData}
                      fullWidth
                    />
                  ) : null}
                </View>
              </Surface>
            ) : (
              <>
                {/* Monthly Overall Budget Hero Card */}
                <Surface level="surface1" radius="md" padding={5} style={styles.heroCard}>
                  <View style={styles.heroHeaderRow}>
                    <Text variant="subhead" tone="secondary" style={styles.heroTitleFlex}>
                      {`${formatMonthHeading(selectedMonthKey)} spending budget`}
                    </Text>
                    {budgetSummary.overallStatus ? (
                      <View
                        style={[
                          styles.statusBadge,
                          budgetSummary.overallStatus === 'over_budget'
                            ? styles.statusBadgeDanger
                            : budgetSummary.overallStatus === 'warning'
                              ? styles.statusBadgeWarning
                              : styles.statusBadgeAccent,
                        ]}
                      >
                        <Text
                          variant="caption"
                          tone={resolveBudgetStatusTone(budgetSummary.overallStatus)}
                        >
                          {formatBudgetStatusLabel(budgetSummary.overallStatus)}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  <MoneyText
                    variant="balanceHero"
                    kind="neutral"
                    currencyLabel={totalSpentDisplay.currencyLabel}
                    majorFormatted={totalSpentDisplay.majorFormatted}
                    minorFormatted={totalSpentDisplay.minorFormatted}
                    privacyHidden={privacyHidden}
                  />

                  {budgetSummary.overallLimit && budgetSummary.overallUsedPercent !== null ? (
                    <>
                      <View style={styles.progressTrack}>
                        <View
                          style={[
                            styles.progressFill,
                            {
                              width: `${clampBarPercent(budgetSummary.overallUsedPercent)}%`,
                              backgroundColor: resolveBudgetStatusColor(
                                budgetSummary.overallStatus ?? 'on_track',
                              ),
                            },
                          ]}
                        />
                      </View>

                      <View style={styles.heroMetaRow}>
                        <Text variant="caption" tone="secondary">
                          {privacyHidden
                            ? '••••'
                            : budgetSummary.overallOverBudgetAmount.amountMinor > 0n
                              ? `Over by ${formatMoneyParts(budgetSummary.overallOverBudgetAmount).formatted}`
                              : `${formatMoneyParts(budgetSummary.overallRemaining!).formatted} remaining`}
                        </Text>
                        <Text variant="caption" tone="tertiary" style={styles.tabularText}>
                          {privacyHidden
                            ? '••'
                            : `${budgetSummary.overallUsedPercent.toString()}% of ${overallLimitFormatted}`}
                        </Text>
                      </View>
                    </>
                  ) : (
                    <Text variant="caption" tone="tertiary">
                      {privacyHidden
                        ? 'Category limits allocated'
                        : `${allocatedFormatted} allocated across ${budgetSummary.categories.length} categories`}
                    </Text>
                  )}

                  <View style={styles.heroActionsRow}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={openOverallEditor}
                      style={({ pressed }) => [
                        styles.inlinePill,
                        pressed ? styles.inlinePillPressed : undefined,
                      ]}
                    >
                      <Pencil color={colors.accent.primary} size={14} strokeWidth={2} />
                      <Text variant="caption" tone="accent">
                        {budgetSummary.overallLimit ? 'Edit monthly limit' : 'Set monthly limit'}
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openCategoryEditor(null, null, null)}
                      style={({ pressed }) => [
                        styles.inlinePill,
                        pressed ? styles.inlinePillPressed : undefined,
                      ]}
                    >
                      <Plus color={colors.text.secondary} size={14} strokeWidth={2} />
                      <Text variant="caption" tone="secondary">
                        Category limit
                      </Text>
                    </Pressable>
                  </View>

                  {budgetSummary.excludedTransferCount > 0 ? (
                    <View style={styles.integrityNoteRow}>
                      <ArrowLeftRight color={colors.semantic.transfer} size={14} strokeWidth={2} />
                      <Text variant="caption" tone="tertiary" style={styles.integrityNoteText}>
                        {budgetSummary.excludedTransferCount}{' '}
                        {budgetSummary.excludedTransferCount === 1 ? 'transfer' : 'transfers'}{' '}
                        excluded; refunds reduce net category spend.
                      </Text>
                    </View>
                  ) : null}
                </Surface>

                {/* Category Budgets List */}
                <View style={styles.section}>
                  <View style={styles.sectionHeaderRow}>
                    <Text variant="sectionTitle">Category budgets</Text>
                    <Text variant="caption" tone="tertiary">
                      {budgetSummary.overBudgetCategoryCount > 0
                        ? `${budgetSummary.overBudgetCategoryCount} over budget`
                        : `${budgetSummary.categories.length} active`}
                    </Text>
                  </View>

                  {budgetSummary.categories.length === 0 ? (
                    <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
                      <Text variant="subhead" tone="secondary">
                        No category limits yet. Add category budgets to track Housing, Groceries, or
                        Shopping individually.
                      </Text>
                      <Button
                        label="Add category budget"
                        variant="secondary"
                        onPress={() => openCategoryEditor(null, null, null)}
                      />
                    </Surface>
                  ) : (
                    <Surface level="surface1" radius="md" padding={5} style={styles.listCard}>
                      {budgetSummary.categories.map((row, idx) => {
                        const cat = snapshot.categoriesById.get(row.categoryId);
                        const catColor = resolveChartColor(cat?.color);
                        const barColor = resolveBudgetStatusColor(row.status);
                        const spentFmt = formatMoneyParts(row.spent).formatted;
                        const limitFmt = formatMoneyParts(row.limit).formatted;
                        const statusText =
                          row.status === 'over_budget'
                            ? `Over by ${formatMoneyParts(row.overBudgetAmount).formatted}`
                            : `${formatMoneyParts(row.remaining).formatted} left`;

                        return (
                          <React.Fragment key={row.budgetItemId}>
                            {idx > 0 ? <Divider /> : null}
                            <View style={styles.budgetRowWrap}>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`${cat?.name ?? 'Category'} budget, ${spentFmt} of ${limitFmt}`}
                                onPress={() =>
                                  router.push({
                                    pathname: '/(tabs)/activity',
                                    params: {
                                      categoryId: row.categoryId,
                                      monthKey: selectedMonthKey,
                                    },
                                  })
                                }
                                style={({ pressed }) => [
                                  styles.budgetRowMain,
                                  pressed ? styles.rowPressed : undefined,
                                ]}
                              >
                                <View style={styles.budgetRowTop}>
                                  <View style={styles.rowLeft}>
                                    <View style={styles.categoryIconBox}>
                                      <CategoryIconBadge iconKey={cat?.icon} color={catColor} />
                                    </View>
                                    <View style={styles.rowCopy}>
                                      <Text variant="bodyMedium" numberOfLines={1}>
                                        {cat?.name ?? 'Category'}
                                      </Text>
                                      <Text
                                        variant="caption"
                                        tone={
                                          row.status === 'over_budget'
                                            ? 'danger'
                                            : row.status === 'warning'
                                              ? 'warning'
                                              : 'tertiary'
                                        }
                                        numberOfLines={1}
                                      >
                                        {privacyHidden ? '••••' : statusText}
                                      </Text>
                                    </View>
                                  </View>

                                  <View style={styles.rowRight}>
                                    <Text variant="bodyMedium" style={styles.tabularText}>
                                      {privacyHidden ? '••••' : spentFmt}
                                    </Text>
                                    <Text
                                      variant="caption"
                                      tone="tertiary"
                                      style={styles.tabularText}
                                    >
                                      {privacyHidden
                                        ? '••'
                                        : `of ${limitFmt} (${row.usedPercent.toString()}%)`}
                                    </Text>
                                  </View>
                                </View>

                                <View style={styles.progressTrackSm}>
                                  <View
                                    style={[
                                      styles.progressFill,
                                      {
                                        width: `${clampBarPercent(row.usedPercent)}%`,
                                        backgroundColor: barColor,
                                      },
                                    ]}
                                  />
                                </View>
                              </Pressable>

                              <View style={styles.budgetRowFooter}>
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={`Edit ${cat?.name ?? 'category'} budget`}
                                  onPress={() =>
                                    openCategoryEditor(
                                      row.categoryId,
                                      row.budgetItemId,
                                      row.limit.amountMinor,
                                    )
                                  }
                                  style={styles.rowActionLink}
                                >
                                  <Pencil color={colors.text.tertiary} size={13} strokeWidth={2} />
                                  <Text variant="caption" tone="secondary">
                                    Edit limit
                                  </Text>
                                </Pressable>

                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={`Remove ${cat?.name ?? 'category'} budget`}
                                  onPress={() =>
                                    handleRemoveCategoryBudget(
                                      row.budgetItemId,
                                      cat?.name ?? 'this category',
                                    )
                                  }
                                  style={styles.rowActionLink}
                                >
                                  <Trash2 color={colors.text.tertiary} size={13} strokeWidth={2} />
                                  <Text variant="caption" tone="tertiary">
                                    Remove
                                  </Text>
                                </Pressable>
                              </View>
                            </View>
                          </React.Fragment>
                        );
                      })}
                    </Surface>
                  )}
                </View>

                {/* Unbudgeted Spending Callout */}
                {budgetSummary.unbudgetedCategories.length > 0 ? (
                  <View style={styles.section}>
                    <View style={styles.sectionHeaderRow}>
                      <Text variant="sectionTitle">Unbudgeted spending</Text>
                      <Text variant="caption" tone="tertiary" style={styles.tabularText}>
                        {privacyHidden
                          ? '••••'
                          : formatMoneyParts(budgetSummary.totalUnbudgetedSpend).formatted}
                      </Text>
                    </View>
                    <Surface level="surface1" radius="md" padding={4} style={styles.listCard}>
                      {budgetSummary.unbudgetedCategories.map((item, idx) => {
                        const cat = snapshot.categoriesById.get(item.categoryId);
                        const spentFmt = formatMoneyParts(item.spent).formatted;
                        return (
                          <React.Fragment key={item.categoryId}>
                            {idx > 0 ? <Divider /> : null}
                            <View style={styles.unbudgetedRow}>
                              <View style={styles.rowCopy}>
                                <Text variant="bodyMedium">{cat?.name ?? 'Category'}</Text>
                                <Text variant="caption" tone="tertiary">
                                  {privacyHidden ? '••••' : `${spentFmt} spent`}
                                </Text>
                              </View>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => openCategoryEditor(item.categoryId, null, null)}
                                style={styles.setLimitBtn}
                              >
                                <Text variant="caption" tone="accent">
                                  Set limit
                                </Text>
                              </Pressable>
                            </View>
                          </React.Fragment>
                        );
                      })}
                    </Surface>
                  </View>
                ) : null}
              </>
            )}
          </>
        ) : (
          /* ===================== GOALS TAB ===================== */
          <>
            {goalsOverview.goals.length === 0 ? (
              <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
                <Text variant="sectionTitle">Save toward a milestone</Text>
                <Text variant="subhead" tone="secondary">
                  Track an emergency fund, hardware upgrade, or travel target. Goal contributions
                  persist in SQLite separately from expenses so spending analytics stay exact.
                </Text>
                <View style={styles.emptyActions}>
                  <Button
                    label="Create savings goal"
                    variant="primary"
                    onPress={() => router.push('/goal/new')}
                    fullWidth
                  />
                  {isLedgerEmpty ? (
                    <Button
                      label="Load sample data"
                      variant="secondary"
                      onPress={loadDemoData}
                      fullWidth
                    />
                  ) : null}
                </View>
              </Surface>
            ) : (
              <>
                {/* Goals Overview Hero */}
                {primaryGoalTotals && primaryGoalSavedDisplay ? (
                  <Surface level="surface1" radius="md" padding={5} style={styles.heroCard}>
                    <View style={styles.heroHeaderRow}>
                      <Text variant="subhead" tone="secondary" style={styles.heroTitleFlex}>
                        Total saved across goals
                      </Text>
                      <View style={[styles.statusBadge, styles.statusBadgeAccent]}>
                        <Text variant="caption" tone="accent">
                          {privacyHidden
                            ? '••'
                            : `${primaryGoalTotals.progressPercent.toString()}% funded`}
                        </Text>
                      </View>
                    </View>

                    <MoneyText
                      variant="balanceHero"
                      kind="income"
                      currencyLabel={primaryGoalSavedDisplay.currencyLabel}
                      majorFormatted={primaryGoalSavedDisplay.majorFormatted}
                      minorFormatted={primaryGoalSavedDisplay.minorFormatted}
                      privacyHidden={privacyHidden}
                    />

                    <View style={styles.progressTrack}>
                      <View
                        style={[
                          styles.progressFill,
                          {
                            width: `${clampBarPercent(primaryGoalTotals.progressPercent)}%`,
                            backgroundColor: colors.accent.action,
                          },
                        ]}
                      />
                    </View>

                    <View style={styles.heroMetaRow}>
                      <Text variant="caption" tone="secondary">
                        {privacyHidden
                          ? '••••'
                          : `${formatMoneyParts(primaryGoalTotals.remainingTotal).formatted} remaining`}
                      </Text>
                      <Text variant="caption" tone="tertiary" style={styles.tabularText}>
                        {privacyHidden
                          ? '••'
                          : `Target ${formatMoneyParts(primaryGoalTotals.targetTotal).formatted}`}
                      </Text>
                    </View>

                    <View style={styles.integrityNoteRow}>
                      <ShieldCheck color={colors.accent.primary} size={14} strokeWidth={2} />
                      <Text variant="caption" tone="tertiary" style={styles.integrityNoteText}>
                        Goal allocations are tracked separately from expenses and never inflate
                        monthly spending.
                      </Text>
                    </View>
                  </Surface>
                ) : null}

                {/* Savings Goals List */}
                <View style={styles.section}>
                  <View style={styles.sectionHeaderRow}>
                    <Text variant="sectionTitle">Your goals</Text>
                    <Text variant="caption" tone="tertiary">
                      {goalsOverview.goals.length}{' '}
                      {goalsOverview.goals.length === 1 ? 'goal' : 'goals'}
                    </Text>
                  </View>

                  <View style={styles.goalsList}>
                    {goalsOverview.goals.map((item) => {
                      const accentColor = resolveChartColor(item.goal.color);
                      const savedFmt = formatMoneyParts(item.savedAmount).formatted;
                      const targetFmt = formatMoneyParts(item.targetAmount).formatted;
                      const remainingFmt = formatMoneyParts(item.remainingAmount).formatted;

                      return (
                        <Surface
                          key={item.goal.id}
                          level="surface1"
                          radius="md"
                          padding={5}
                          style={styles.goalCard}
                        >
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Open ${item.goal.name} savings goal`}
                            onPress={() => router.push(`/goal/${item.goal.id}`)}
                            style={({ pressed }) => [
                              styles.goalCardBody,
                              pressed ? styles.rowPressed : undefined,
                            ]}
                          >
                            <View style={styles.goalTopRow}>
                              <View style={styles.rowLeft}>
                                <View style={styles.categoryIconBox}>
                                  {item.isAchieved ? (
                                    <CheckCircle2
                                      color={colors.accent.primary}
                                      size={18}
                                      strokeWidth={2}
                                    />
                                  ) : (
                                    <Target color={accentColor} size={18} strokeWidth={1.85} />
                                  )}
                                </View>
                                <View style={styles.rowCopy}>
                                  <Text variant="bodyMedium" numberOfLines={1}>
                                    {item.goal.name}
                                  </Text>
                                  <Text variant="caption" tone="tertiary" numberOfLines={1}>
                                    {item.goal.targetDate
                                      ? `Target ${formatSectionDateLabel(item.goal.targetDate)}`
                                      : `${item.contributionCount} ${item.contributionCount === 1 ? 'entry' : 'entries'}`}
                                  </Text>
                                </View>
                              </View>

                              <View style={[styles.statusBadge, styles.statusBadgeAccent]}>
                                <Text variant="caption" tone="accent" style={styles.tabularText}>
                                  {privacyHidden
                                    ? '••'
                                    : item.isAchieved
                                      ? 'Achieved'
                                      : `${item.progressPercent.toString()}%`}
                                </Text>
                              </View>
                            </View>

                            <View style={styles.goalAmountsRow}>
                              <Text variant="sectionTitle" style={styles.tabularText}>
                                {privacyHidden ? '••••' : savedFmt}
                              </Text>
                              <Text variant="caption" tone="tertiary" style={styles.tabularText}>
                                {privacyHidden ? '••' : `of ${targetFmt}`}
                              </Text>
                            </View>

                            <View style={styles.progressTrackSm}>
                              <View
                                style={[
                                  styles.progressFill,
                                  {
                                    width: `${clampBarPercent(item.progressPercent)}%`,
                                    backgroundColor: item.isAchieved
                                      ? colors.accent.primary
                                      : accentColor,
                                  },
                                ]}
                              />
                            </View>

                            <View style={styles.goalBottomRow}>
                              <Text variant="caption" tone="secondary">
                                {privacyHidden
                                  ? '••••'
                                  : item.isAchieved
                                    ? 'Goal funded'
                                    : `${remainingFmt} to go`}
                              </Text>

                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`Add funds to ${item.goal.name}`}
                                onPress={() =>
                                  router.push({
                                    pathname: '/goal/[id]',
                                    params: { id: item.goal.id, action: 'contribute' },
                                  })
                                }
                                style={styles.addFundsPill}
                              >
                                <Plus color={colors.accent.primary} size={13} strokeWidth={2.2} />
                                <Text variant="caption" tone="accent">
                                  Add funds
                                </Text>
                              </Pressable>
                            </View>
                          </Pressable>
                        </Surface>
                      );
                    })}
                  </View>

                  <Button
                    label="New savings goal"
                    variant="secondary"
                    onPress={() => router.push('/goal/new')}
                    fullWidth
                  />
                </View>
              </>
            )}
          </>
        )}
      </KeyboardAwareScrollView>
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
  segmentContainer: {
    paddingHorizontal: layout.screenGutter,
    paddingBottom: spacing[3],
  },
  segmentTrack: {
    flexDirection: 'row',
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    padding: 4,
    gap: 4,
  },
  segmentTab: {
    flex: 1,
    height: 40,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentTabActive: {
    backgroundColor: colors.accent.subtle,
  },
  scrollContent: {
    paddingHorizontal: layout.screenGutter,
    paddingBottom: spacing[8],
    gap: spacing[5],
  },
  monthStepper: {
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
  editorCard: {
    gap: spacing[3],
  },
  chipRow: {
    gap: spacing[2],
  },
  chip: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  chipActive: {
    backgroundColor: colors.accent.subtle,
    borderColor: colors.accent.primary,
  },
  textInput: {
    ...typography.body,
    color: colors.text.primary,
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
  },
  editorActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
  },
  emptyCard: {
    gap: spacing[3],
  },
  emptyActions: {
    gap: spacing[2] + 2,
    marginTop: spacing[2],
  },
  heroCard: {
    gap: spacing[3] + 2,
  },
  heroHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  heroTitleFlex: {
    flex: 1,
  },
  statusBadge: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1] + 2,
    borderRadius: radii.pill,
  },
  statusBadgeAccent: {
    backgroundColor: colors.accent.subtle,
  },
  statusBadgeWarning: {
    backgroundColor: colors.semantic.warningSubtle,
  },
  statusBadgeDanger: {
    backgroundColor: colors.semantic.dangerSubtle,
  },
  progressTrack: {
    height: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface3,
    overflow: 'hidden',
  },
  progressTrackSm: {
    height: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radii.pill,
  },
  heroMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  heroActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
    paddingTop: spacing[1],
  },
  inlinePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1] + 2,
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  inlinePillPressed: {
    backgroundColor: colors.bg.surface3,
  },
  integrityNoteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
    paddingTop: spacing[1],
  },
  integrityNoteText: {
    flex: 1,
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
  listCard: {
    gap: spacing[1],
  },
  budgetRowWrap: {
    paddingVertical: spacing[2] + 2,
    gap: spacing[2],
  },
  budgetRowMain: {
    gap: spacing[2] + 2,
  },
  rowPressed: {
    opacity: 0.75,
  },
  budgetRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  rowLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
    minWidth: 0,
  },
  categoryIconBox: {
    width: 38,
    height: 38,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowCopy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  rowRight: {
    alignItems: 'flex-end',
    gap: 2,
  },
  budgetRowFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing[4],
    paddingTop: spacing[1],
  },
  rowActionLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1],
    paddingVertical: spacing[1],
  },
  unbudgetedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing[2] + 2,
    gap: spacing[3],
  },
  setLimitBtn: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1] + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
  },
  goalsList: {
    gap: spacing[3],
  },
  goalCard: {
    gap: spacing[3],
  },
  goalCardBody: {
    gap: spacing[3],
  },
  goalTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  goalAmountsRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing[2],
  },
  goalBottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  addFundsPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1],
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1] + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
  },
  tabularText: {
    fontVariant: ['tabular-nums'],
  },
  });
}
