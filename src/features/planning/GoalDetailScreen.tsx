import { useThemedStyles } from "@/ui/theme";
import { useLocalSearchParams, useRouter } from 'expo-router';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  Pencil,
  ShieldCheck,
  Target,
  Trash2,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Uuid } from '@/core/ids';
import { absBigInt, createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import { deriveSnapshotGoalsOverview, formatUtcDateToIso, shiftIsoDate } from '@/data/localRuntime';
import type { GoalStatus } from '@/data/repositories';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatMoneyForDisplay,
  formatSectionDateLabel,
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

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function clampBarPercent(pct: bigint): number {
  if (pct <= 0n) return 0;
  if (pct >= 100n) return 100;
  return Number(pct);
}

export function GoalDetailScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string; action?: string }>();
  const {
    status,
    snapshot,
    privacyHidden,
    updateSavingsGoal,
    deleteSavingsGoal,
    addGoalContribution,
    deleteGoalContribution,
  } = useFinance();

  const goalId = typeof params.id === 'string' ? (params.id as Uuid) : null;
  const routeAction = params.action === 'contribute' ? 'deposit' : null;

  const [contribModeOverride, setContribModeOverride] = useState<{
    readonly forKey: string;
    readonly mode: 'deposit' | 'withdraw' | null;
  }>({ forKey: `${goalId ?? ''}|${routeAction ?? ''}`, mode: routeAction });

  const activeContribMode =
    contribModeOverride.forKey === `${goalId ?? ''}|${routeAction ?? ''}`
      ? contribModeOverride.mode
      : routeAction;

  const setContribMode = (mode: 'deposit' | 'withdraw' | null) => {
    setContribModeOverride({ forKey: `${goalId ?? ''}|${routeAction ?? ''}`, mode });
    setContribError(null);
  };

  const [todayIso] = useState(() => formatUtcDateToIso(Date.now()));
  const [amountInput, setAmountInput] = useState('');
  const [dateInput, setDateInput] = useState(todayIso);
  const [noteInput, setNoteInput] = useState('');
  const [contribError, setContribError] = useState<string | null>(null);

  const [editingGoal, setEditingGoal] = useState(false);
  const [editName, setEditName] = useState('');
  const [editTarget, setEditTarget] = useState('');
  const [editTargetDate, setEditTargetDate] = useState('');
  const [editStatus, setEditStatus] = useState<GoalStatus>('active');
  const [editNotes, setEditNotes] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const goalsOverview = useMemo(
    () => (snapshot ? deriveSnapshotGoalsOverview(snapshot) : null),
    [snapshot],
  );

  const goalProgress = useMemo(() => {
    if (!goalsOverview || !goalId) return null;
    return goalsOverview.goals.find((g) => g.goal.id === goalId) ?? null;
  }, [goalsOverview, goalId]);

  if (status === 'loading' || !snapshot) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Loading goal
        </Text>
      </SafeAreaView>
    );
  }

  if (!goalProgress) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <Text variant="sectionTitle">Goal not found</Text>
        <Text variant="subhead" tone="secondary">
          This savings goal may have been deleted or archived.
        </Text>
        <Button label="Go back" variant="secondary" onPress={() => router.back()} />
      </SafeAreaView>
    );
  }

  const { goal } = goalProgress;
  const accentColor = resolveChartColor(goal.color);
  const savedDisplay = formatMoneyForDisplay(goalProgress.savedAmount);
  const targetFmt = formatMoneyParts(goalProgress.targetAmount).formatted;
  const remainingFmt = formatMoneyParts(goalProgress.remainingAmount).formatted;

  const openEditGoal = () => {
    const targetParts = formatMoneyParts(goalProgress.targetAmount);
    const rawTarget = targetParts.majorFormatted.replace(/,/g, '');
    setEditName(goal.name);
    setEditTarget(
      targetParts.minorFormatted ? `${rawTarget}.${targetParts.minorFormatted}` : rawTarget,
    );
    setEditTargetDate(goal.targetDate ?? '');
    setEditStatus(goal.status);
    setEditNotes(goal.notes ?? '');
    setEditError(null);
    setEditingGoal(true);
    setContribMode(null);
  };

  const handleSaveEdit = () => {
    setEditError(null);
    const trimmedName = editName.trim();
    if (trimmedName.length === 0) {
      setEditError('Enter a goal name.');
      return;
    }

    let nextTargetMinor: bigint;
    try {
      const parsed = parseMoneyInput(editTarget.trim(), goal.currency);
      if (parsed.amountMinor <= 0n) {
        setEditError('Target amount must be greater than zero.');
        return;
      }
      nextTargetMinor = parsed.amountMinor;
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Enter a valid target amount.');
      return;
    }

    const trimmedDate = editTargetDate.trim();
    if (trimmedDate.length > 0 && !ISO_DATE_RE.test(trimmedDate)) {
      setEditError('Target date must use YYYY-MM-DD format.');
      return;
    }

    try {
      updateSavingsGoal(goal.id, {
        name: trimmedName,
        targetAmountMinor: nextTargetMinor,
        targetDate: trimmedDate.length > 0 ? trimmedDate : null,
        status: editStatus,
        notes: editNotes.trim().length > 0 ? editNotes.trim() : null,
      });
      setEditingGoal(false);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not update goal.');
    }
  };

  const handleSaveContribution = () => {
    if (!activeContribMode) return;
    setContribError(null);
    const trimmedAmt = amountInput.trim();
    if (trimmedAmt.length === 0) {
      setContribError('Enter an amount greater than zero.');
      return;
    }

    let positiveMinor: bigint;
    try {
      const parsed = parseMoneyInput(trimmedAmt, goal.currency);
      if (parsed.amountMinor <= 0n) {
        setContribError('Amount must be greater than zero.');
        return;
      }
      positiveMinor = parsed.amountMinor;
    } catch (err) {
      setContribError(err instanceof Error ? err.message : 'Enter a valid amount.');
      return;
    }

    const trimmedDate = dateInput.trim();
    if (!ISO_DATE_RE.test(trimmedDate)) {
      setContribError('Date must use YYYY-MM-DD format.');
      return;
    }

    const signedMinor = activeContribMode === 'withdraw' ? -positiveMinor : positiveMinor;
    try {
      addGoalContribution({
        goalId: goal.id,
        amountMinor: signedMinor,
        contributedOn: trimmedDate,
        note: noteInput.trim().length > 0 ? noteInput.trim() : null,
      });
      setAmountInput('');
      setNoteInput('');
      setContribMode(null);
    } catch (err) {
      setContribError(err instanceof Error ? err.message : 'Could not record entry.');
    }
  };

  const handleDeleteContribution = (contributionId: Uuid, formattedAmount: string) => {
    Alert.alert('Delete contribution', `Remove this ${formattedAmount} entry from ${goal.name}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => deleteGoalContribution(contributionId),
      },
    ]);
  };

  const handleDeleteGoal = () => {
    Alert.alert(
      'Delete savings goal',
      `Delete "${goal.name}"? Your bank/cash account balances and transactions are unaffected.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            deleteSavingsGoal(goal.id);
            router.back();
          },
        },
      ],
    );
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {/* Top Bar */}
      <View style={styles.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
        >
          <ChevronLeft color={colors.text.primary} size={22} strokeWidth={2} />
        </Pressable>
        <Text variant="sectionTitle" numberOfLines={1} style={styles.headerTitle}>
          {goal.name}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Edit goal"
          onPress={openEditGoal}
          style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
        >
          <Pencil color={colors.text.secondary} size={18} strokeWidth={2} />
        </Pressable>
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Hero Progress Card */}
        <Surface level="surface1" radius="md" padding={5} style={styles.heroCard}>
          <View style={styles.heroTopRow}>
            <View style={styles.heroBadgeRow}>
              <View style={styles.goalIconBox}>
                {goalProgress.isAchieved ? (
                  <CheckCircle2 color={colors.accent.primary} size={20} strokeWidth={2} />
                ) : (
                  <Target color={accentColor} size={20} strokeWidth={1.85} />
                )}
              </View>
              <Text variant="subhead" tone="secondary">
                Saved so far
              </Text>
            </View>

            <View style={styles.statusPill}>
              <Text variant="caption" tone="accent" style={styles.tabularText}>
                {privacyHidden
                  ? '••'
                  : goalProgress.isAchieved
                    ? 'Achieved'
                    : `${goalProgress.progressPercent.toString()}%`}
              </Text>
            </View>
          </View>

          <MoneyText
            variant="balanceHero"
            kind="income"
            currencyLabel={savedDisplay.currencyLabel}
            majorFormatted={savedDisplay.majorFormatted}
            minorFormatted={savedDisplay.minorFormatted}
            privacyHidden={privacyHidden}
          />

          <View style={styles.progressTrack}>
            <View
              style={[
                styles.progressFill,
                {
                  width: `${clampBarPercent(goalProgress.progressPercent)}%`,
                  backgroundColor: goalProgress.isAchieved ? colors.accent.primary : accentColor,
                },
              ]}
            />
          </View>

          <View style={styles.heroMetaRow}>
            <Text variant="caption" tone="secondary">
              {privacyHidden
                ? '••••'
                : goalProgress.isAchieved
                  ? 'Target reached'
                  : `${remainingFmt} remaining`}
            </Text>
            <Text variant="caption" tone="tertiary" style={styles.tabularText}>
              {privacyHidden ? '••' : `Target ${targetFmt}`}
            </Text>
          </View>

          {goal.targetDate || goal.notes ? (
            <View style={styles.metaNotesBox}>
              {goal.targetDate ? (
                <Text variant="caption" tone="tertiary">
                  Target date {formatSectionDateLabel(goal.targetDate)}
                </Text>
              ) : null}
              {goal.notes ? (
                <Text variant="caption" tone="secondary">
                  {goal.notes}
                </Text>
              ) : null}
            </View>
          ) : null}

          {/* Quick Actions */}
          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setEditingGoal(false);
                setContribMode(activeContribMode === 'deposit' ? null : 'deposit');
              }}
              style={({ pressed }) => [
                styles.primaryActionBtn,
                pressed ? styles.primaryActionBtnPressed : undefined,
              ]}
            >
              <ArrowDownLeft color={colors.text.onAccent} size={17} strokeWidth={2.2} />
              <Text variant="bodyMedium" tone="onAccent">
                Add funds
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setEditingGoal(false);
                setContribMode(activeContribMode === 'withdraw' ? null : 'withdraw');
              }}
              style={({ pressed }) => [
                styles.secondaryActionBtn,
                pressed ? styles.secondaryActionBtnPressed : undefined,
              ]}
            >
              <ArrowUpRight color={colors.text.primary} size={17} strokeWidth={2} />
              <Text variant="bodyMedium">Withdraw</Text>
            </Pressable>
          </View>

          <View style={styles.integrityRow}>
            <ShieldCheck color={colors.accent.primary} size={14} strokeWidth={2} />
            <Text variant="caption" tone="tertiary" style={styles.integrityText}>
              Goal deposits and withdrawals do not count as monthly expenses or income.
            </Text>
          </View>
        </Surface>

        {/* Inline Contribution / Withdrawal Form */}
        {activeContribMode ? (
          <Surface level="surface2" radius="md" padding={5} style={styles.formCard}>
            <Text variant="sectionTitle">
              {activeContribMode === 'deposit' ? 'Add funds to goal' : 'Withdraw from goal'}
            </Text>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Amount ({goal.currency})
              </Text>
              <TextInput
                value={amountInput}
                onChangeText={setAmountInput}
                keyboardType="decimal-pad"
                placeholder="e.g. 25000"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                accessibilityLabel="Contribution amount"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Date
              </Text>
              <View style={styles.dateRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDateInput(todayIso)}
                  style={[styles.dateChip, dateInput === todayIso ? styles.dateChipActive : null]}
                >
                  <Text variant="caption" tone={dateInput === todayIso ? 'accent' : 'secondary'}>
                    Today
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDateInput(shiftIsoDate(todayIso, -1))}
                  style={[
                    styles.dateChip,
                    dateInput === shiftIsoDate(todayIso, -1) ? styles.dateChipActive : null,
                  ]}
                >
                  <Text
                    variant="caption"
                    tone={dateInput === shiftIsoDate(todayIso, -1) ? 'accent' : 'secondary'}
                  >
                    Yesterday
                  </Text>
                </Pressable>
                <TextInput
                  value={dateInput}
                  onChangeText={setDateInput}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={colors.text.tertiary}
                  selectionColor={colors.accent.primary}
                  maxLength={10}
                  accessibilityLabel="Contribution date"
                  style={[styles.input, styles.dateInputFlex]}
                />
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Note (optional)
              </Text>
              <TextInput
                value={noteInput}
                onChangeText={setNoteInput}
                placeholder="e.g. Monthly payroll savings"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                maxLength={140}
                accessibilityLabel="Contribution note"
                style={styles.input}
              />
            </View>

            {contribError ? (
              <Text variant="caption" tone="danger">
                {contribError}
              </Text>
            ) : null}

            <View style={styles.editorActions}>
              <Button
                label={activeContribMode === 'deposit' ? 'Record deposit' : 'Record withdrawal'}
                variant="primary"
                onPress={handleSaveContribution}
              />
              <Button label="Cancel" variant="secondary" onPress={() => setContribMode(null)} />
            </View>
          </Surface>
        ) : null}

        {/* Inline Edit Goal Form */}
        {editingGoal ? (
          <Surface level="surface2" radius="md" padding={5} style={styles.formCard}>
            <Text variant="sectionTitle">Edit goal</Text>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Goal name
              </Text>
              <TextInput
                value={editName}
                onChangeText={setEditName}
                maxLength={60}
                accessibilityLabel="Edit goal name"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Target amount ({goal.currency})
              </Text>
              <TextInput
                value={editTarget}
                onChangeText={setEditTarget}
                keyboardType="decimal-pad"
                accessibilityLabel="Edit target amount"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Target date (optional, YYYY-MM-DD)
              </Text>
              <TextInput
                value={editTargetDate}
                onChangeText={setEditTargetDate}
                placeholder="2027-06-30"
                placeholderTextColor={colors.text.tertiary}
                maxLength={10}
                accessibilityLabel="Edit target date"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Status
              </Text>
              <View style={styles.dateRow}>
                {(['active', 'paused', 'achieved'] as const).map((st) => {
                  const selected = editStatus === st;
                  return (
                    <Pressable
                      key={st}
                      accessibilityRole="button"
                      onPress={() => setEditStatus(st)}
                      style={[styles.dateChip, selected ? styles.dateChipActive : null]}
                    >
                      <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                        {st === 'active' ? 'Active' : st === 'paused' ? 'Paused' : 'Achieved'}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Notes
              </Text>
              <TextInput
                value={editNotes}
                onChangeText={setEditNotes}
                maxLength={500}
                multiline
                accessibilityLabel="Edit goal notes"
                style={styles.input}
              />
            </View>

            {editError ? (
              <Text variant="caption" tone="danger">
                {editError}
              </Text>
            ) : null}

            <View style={styles.editorActions}>
              <Button label="Save changes" variant="primary" onPress={handleSaveEdit} />
              <Button label="Cancel" variant="secondary" onPress={() => setEditingGoal(false)} />
            </View>
          </Surface>
        ) : null}

        {/* Contribution History */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text variant="sectionTitle">Contribution history</Text>
            <Text variant="caption" tone="tertiary">
              {goalProgress.contributionCount}{' '}
              {goalProgress.contributionCount === 1 ? 'entry' : 'entries'}
            </Text>
          </View>

          {goalProgress.contributions.length === 0 ? (
            <Surface level="surface1" radius="md" padding={5}>
              <Text variant="subhead" tone="secondary">
                No contributions recorded yet. Tap Add funds to log your first allocation.
              </Text>
            </Surface>
          ) : (
            <Surface level="surface1" radius="md" padding={5} style={styles.historyCard}>
              {goalProgress.contributions.map((c, idx) => {
                const isWithdrawal = c.goalAmountMinor < 0n;
                const absMoney = createMoney(absBigInt(c.goalAmountMinor), goal.currency);
                const formatted = formatMoneyParts(absMoney).formatted;
                const signedLabel = isWithdrawal ? `−${formatted}` : `+${formatted}`;

                return (
                  <React.Fragment key={c.id}>
                    {idx > 0 ? <Divider /> : null}
                    <View style={styles.historyRow}>
                      <View style={styles.historyLeft}>
                        <Text variant="bodyMedium" numberOfLines={1}>
                          {c.note ?? (isWithdrawal ? 'Withdrawal' : 'Contribution')}
                        </Text>
                        <Text variant="caption" tone="tertiary">
                          {formatSectionDateLabel(c.contributedOn)}
                        </Text>
                      </View>
                      <View style={styles.historyRight}>
                        <Text
                          variant="bodyMedium"
                          tone={isWithdrawal ? 'warning' : 'accent'}
                          style={styles.tabularText}
                        >
                          {privacyHidden ? '••••' : signedLabel}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Delete ${signedLabel} contribution`}
                          onPress={() => handleDeleteContribution(c.id, signedLabel)}
                          style={styles.trashBtn}
                        >
                          <Trash2 color={colors.text.tertiary} size={15} strokeWidth={1.8} />
                        </Pressable>
                      </View>
                    </View>
                  </React.Fragment>
                );
              })}
            </Surface>
          )}
        </View>

        {/* Delete Goal */}
        <Pressable
          accessibilityRole="button"
          onPress={handleDeleteGoal}
          style={({ pressed }) => [
            styles.deleteGoalBtn,
            pressed ? styles.deleteGoalBtnPressed : undefined,
          ]}
        >
          <Trash2 color={colors.semantic.danger} size={17} strokeWidth={2} />
          <Text variant="bodyMedium" tone="danger">
            Delete goal
          </Text>
        </Pressable>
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
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: layout.screenGutter,
    paddingTop: spacing[2],
    paddingBottom: spacing[3],
    gap: spacing[2],
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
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
  scrollContent: {
    paddingHorizontal: layout.screenGutter,
    paddingBottom: spacing[10],
    gap: spacing[5],
  },
  heroCard: {
    gap: spacing[3] + 2,
  },
  heroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing[3],
  },
  heroBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2] + 2,
  },
  goalIconBox: {
    width: 36,
    height: 36,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusPill: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1] + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
  },
  progressTrack: {
    height: 8,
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
  metaNotesBox: {
    gap: spacing[1],
    paddingTop: spacing[1],
  },
  actionsRow: {
    flexDirection: 'row',
    gap: spacing[3],
    paddingTop: spacing[1],
  },
  primaryActionBtn: {
    flex: 1,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.action,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  primaryActionBtnPressed: {
    backgroundColor: colors.accent.actionPressed,
  },
  secondaryActionBtn: {
    flex: 1,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  secondaryActionBtnPressed: {
    backgroundColor: colors.bg.surface3,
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
  formCard: {
    gap: spacing[3] + 2,
  },
  fieldGroup: {
    gap: spacing[2],
  },
  input: {
    ...typography.body,
    color: colors.text.primary,
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
  },
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
    flexWrap: 'wrap',
  },
  dateChip: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  dateChipActive: {
    backgroundColor: colors.accent.subtle,
    borderColor: colors.accent.primary,
  },
  dateInputFlex: {
    flex: 1,
    minWidth: 120,
  },
  editorActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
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
  historyCard: {
    gap: spacing[1],
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing[2] + 2,
    gap: spacing[3],
  },
  historyLeft: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  historyRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  trashBtn: {
    padding: spacing[1] + 2,
  },
  deleteGoalBtn: {
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.semantic.dangerSubtle,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  deleteGoalBtnPressed: {
    opacity: 0.8,
  },
  tabularText: {
    fontVariant: ['tabular-nums'],
  },
  });
}
