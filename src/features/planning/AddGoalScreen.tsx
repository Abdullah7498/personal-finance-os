import { useRouter } from 'expo-router';
import { X } from 'lucide-react-native';
import React, { useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { CurrencyCode } from '@/core/currency';
import { parseMoneyInput } from '@/core/money';
import { useFinance } from '@/features/finance/FinanceProvider';
import { formatCurrencyHint, resolveChartColor } from '@/features/finance/formatters';
import { Button, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

const GOAL_CURRENCIES: readonly CurrencyCode[] = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR'];

const GOAL_COLORS: readonly { readonly token: string; readonly label: string }[] = [
  { token: 'chart.emerald', label: 'Emerald' },
  { token: 'chart.azure', label: 'Azure' },
  { token: 'chart.teal', label: 'Teal' },
  { token: 'chart.amber', label: 'Amber' },
  { token: 'chart.orchid', label: 'Orchid' },
];

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export function AddGoalScreen() {
  const router = useRouter();
  const { snapshot, createSavingsGoal } = useFinance();

  const defaultCurrency: CurrencyCode = snapshot?.ledger.reportingCurrency ?? 'PKR';

  const [name, setName] = useState('');
  const [currency, setCurrency] = useState<CurrencyCode>(defaultCurrency);
  const [targetInput, setTargetInput] = useState('');
  const [startingInput, setStartingInput] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [colorToken, setColorToken] = useState('chart.emerald');
  const [notes, setNotes] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleSave = () => {
    setErrorText(null);
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setErrorText('Enter a name for this savings goal.');
      return;
    }

    let targetAmountMinor: bigint;
    try {
      const parsed = parseMoneyInput(targetInput.trim(), currency);
      if (parsed.amountMinor <= 0n) {
        setErrorText('Target amount must be greater than zero.');
        return;
      }
      targetAmountMinor = parsed.amountMinor;
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Enter a valid target amount.');
      return;
    }

    let startingAmountMinor = 0n;
    if (startingInput.trim().length > 0) {
      try {
        const parsedStart = parseMoneyInput(startingInput.trim(), currency);
        if (parsedStart.amountMinor < 0n) {
          setErrorText('Starting amount cannot be negative.');
          return;
        }
        startingAmountMinor = parsedStart.amountMinor;
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Enter a valid starting amount.');
        return;
      }
    }

    const trimmedDate = targetDate.trim();
    if (trimmedDate.length > 0 && !ISO_DATE_RE.test(trimmedDate)) {
      setErrorText('Target date must use YYYY-MM-DD format.');
      return;
    }

    try {
      createSavingsGoal({
        name: trimmedName,
        targetAmountMinor,
        currency,
        startingAmountMinor,
        targetDate: trimmedDate.length > 0 ? trimmedDate : null,
        color: colorToken,
        notes: notes.trim().length > 0 ? notes.trim() : null,
      });
      router.back();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not create savings goal.');
    }
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top', 'bottom']}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* Modal Header */}
        <View style={styles.topBar}>
          <Text variant="screenTitle">New savings goal</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={() => router.back()}
            style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
          >
            <X color={colors.text.secondary} size={20} strokeWidth={2} />
          </Pressable>
        </View>

        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <Surface level="surface1" radius="md" padding={5} style={styles.formCard}>
            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Goal name
              </Text>
              <TextInput
                value={name}
                onChangeText={setName}
                placeholder="e.g. Emergency fund, Home down payment"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                maxLength={60}
                accessibilityLabel="Goal name"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Currency
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                {GOAL_CURRENCIES.map((code) => {
                  const selected = currency === code;
                  return (
                    <Pressable
                      key={code}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setCurrency(code)}
                      style={[styles.chip, selected ? styles.chipActive : undefined]}
                    >
                      <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                        {formatCurrencyHint(code)}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Target amount ({currency})
              </Text>
              <TextInput
                value={targetInput}
                onChangeText={setTargetInput}
                keyboardType="decimal-pad"
                placeholder="e.g. 500000"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                accessibilityLabel="Target amount"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Already saved (optional)
              </Text>
              <TextInput
                value={startingInput}
                onChangeText={setStartingInput}
                keyboardType="decimal-pad"
                placeholder="0"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                accessibilityLabel="Starting saved amount"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Target date (optional, YYYY-MM-DD)
              </Text>
              <TextInput
                value={targetDate}
                onChangeText={setTargetDate}
                placeholder="2027-06-30"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                maxLength={10}
                accessibilityLabel="Target date"
                style={styles.input}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Accent color
              </Text>
              <View style={styles.colorRow}>
                {GOAL_COLORS.map((c) => {
                  const selected = colorToken === c.token;
                  const hex = resolveChartColor(c.token);
                  return (
                    <Pressable
                      key={c.token}
                      accessibilityRole="button"
                      accessibilityLabel={`${c.label} accent`}
                      accessibilityState={{ selected }}
                      onPress={() => setColorToken(c.token)}
                      style={[
                        styles.colorChip,
                        selected ? { borderColor: hex, backgroundColor: colors.bg.surface3 } : null,
                      ]}
                    >
                      <View style={[styles.colorDot, { backgroundColor: hex }]} />
                      <Text variant="caption" tone={selected ? 'primary' : 'secondary'}>
                        {c.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Notes (optional)
              </Text>
              <TextInput
                value={notes}
                onChangeText={setNotes}
                placeholder="Why this goal matters or allocation plan"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                maxLength={500}
                multiline
                accessibilityLabel="Goal notes"
                style={[styles.input, styles.multilineInput]}
              />
            </View>

            <Text variant="caption" tone="tertiary">
              Savings goals track dedicated reserves separately and never count as monthly spending.
            </Text>

            {errorText ? (
              <Text variant="caption" tone="danger">
                {errorText}
              </Text>
            ) : null}
          </Surface>

          <Button label="Create goal" variant="primary" onPress={handleSave} fullWidth />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
  },
  flex: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: layout.screenGutter,
    paddingTop: spacing[2],
    paddingBottom: spacing[3],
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
  formCard: {
    gap: spacing[4],
  },
  fieldGroup: {
    gap: spacing[2],
  },
  input: {
    ...typography.body,
    color: colors.text.primary,
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
  },
  multilineInput: {
    minHeight: 76,
    textAlignVertical: 'top',
  },
  chipRow: {
    gap: spacing[2],
  },
  chip: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  chipActive: {
    backgroundColor: colors.accent.subtle,
    borderColor: colors.accent.primary,
  },
  colorRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
  },
  colorChip: {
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
  colorDot: {
    width: 10,
    height: 10,
    borderRadius: radii.pill,
  },
});
