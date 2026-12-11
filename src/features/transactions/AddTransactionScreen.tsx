import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Delete, X } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { getCurrency, parseFxRateString } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { parseMoneyInput } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import { formatUtcDateToIso, shiftIsoDate } from '@/data/localRuntime';
import { useFinance } from '@/features/finance/FinanceProvider';
import { Button, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

type EntryMode = 'expense' | 'income' | 'transfer';

const KEYPAD_ROWS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['.', '0', 'BACKSPACE'],
] as const;

function appendKeypadChar(current: string, key: string, maxFractionDigits: number): string {
  if (key === 'BACKSPACE') {
    return current.length > 0 ? current.slice(0, -1) : '';
  }
  if (key === '.') {
    if (maxFractionDigits === 0 || current.includes('.')) {
      return current;
    }
    return current.length === 0 ? '0.' : `${current}.`;
  }
  if (!/^\d$/.test(key)) {
    return current;
  }
  const dotIdx = current.indexOf('.');
  if (dotIdx !== -1) {
    const fracLen = current.length - dotIdx - 1;
    if (fracLen >= maxFractionDigits) {
      return current;
    }
  } else if (current.length >= 12) {
    return current;
  }
  if (current === '0') {
    return key;
  }
  return `${current}${key}`;
}

export function AddTransactionScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ type?: string; accountId?: string }>();
  const { snapshot, createCategorizedTransaction, createTransfer } = useFinance();

  const initialMode: EntryMode =
    params.type === 'income' || params.type === 'transfer' ? params.type : 'expense';

  const [mode, setMode] = useState<EntryMode>(initialMode);
  const [amountInput, setAmountInput] = useState('');
  const [destAmountInput, setDestAmountInput] = useState('');
  const [fxRateInput, setFxRateInput] = useState('');
  const [accountId, setAccountId] = useState<Uuid | null>(
    typeof params.accountId === 'string' && params.accountId.length > 0
      ? (params.accountId as Uuid)
      : null,
  );
  const [toAccountId, setToAccountId] = useState<Uuid | null>(null);
  const [categoryId, setCategoryId] = useState<Uuid | null>(null);
  const [todayIso] = useState(() => formatUtcDateToIso(Date.now()));
  const yesterdayIso = shiftIsoDate(todayIso, -1);
  const [localDate, setLocalDate] = useState(todayIso);
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const accounts = useMemo(() => snapshot?.accounts.map((a) => a.account) ?? [], [snapshot]);
  const filteredCategories = useMemo(() => {
    if (!snapshot || mode === 'transfer') return [];
    return snapshot.categories.filter((c) => c.kind === (mode === 'income' ? 'income' : 'expense'));
  }, [snapshot, mode]);

  const effectiveCategoryId: Uuid | null =
    mode === 'transfer'
      ? null
      : filteredCategories.some((c) => c.id === categoryId)
        ? categoryId
        : (filteredCategories[0]?.id ?? null);

  if (!snapshot) {
    return null;
  }

  if (accounts.length === 0) {
    return (
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.topBar}>
          <Text variant="sectionTitle">New entry</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={() => router.back()}
            style={styles.closeBtn}
          >
            <X color={colors.text.primary} size={20} strokeWidth={1.75} />
          </Pressable>
        </View>
        <View style={styles.emptyWrap}>
          <Surface level="surface1" radius="md" padding={5} style={styles.emptyCard}>
            <Text variant="sectionTitle">Add an account first</Text>
            <Text variant="subhead" tone="secondary">
              Create at least one bank, wallet, or cash account before recording transactions.
            </Text>
            <Button
              label="Add account"
              variant="primary"
              onPress={() => router.replace('/account/new')}
              fullWidth
            />
          </Surface>
        </View>
      </SafeAreaView>
    );
  }

  const fromAccount = accounts.find((a) => a.id === accountId) ?? accounts[0]!;
  const toAccount =
    accounts.find((a) => a.id === toAccountId && a.id !== fromAccount.id) ??
    accounts.find((a) => a.id !== fromAccount.id) ??
    null;
  const fromCurrencyDef = getCurrency(fromAccount.currency);
  const reportingCurrency = snapshot.ledger.reportingCurrency;
  const isCrossCurrencyTransfer =
    mode === 'transfer' && toAccount !== null && fromAccount.currency !== toAccount.currency;
  const needsManualFx =
    (mode !== 'transfer' && fromAccount.currency !== reportingCurrency) ||
    (mode === 'transfer' &&
      toAccount !== null &&
      fromAccount.currency !== reportingCurrency &&
      toAccount.currency !== reportingCurrency);

  const handleKeypadPress = (key: string) => {
    void Haptics.selectionAsync();
    setErrorMessage(null);
    setAmountInput((prev) => appendKeypadChar(prev, key, fromCurrencyDef.minorUnit));
  };

  const handleSave = () => {
    setErrorMessage(null);
    if (!isValidIsoLocalDate(localDate.trim())) {
      setErrorMessage('Enter a valid date in YYYY-MM-DD format.');
      return;
    }

    let parsedOut;
    try {
      parsedOut = parseMoneyInput(amountInput, fromAccount.currency);
    } catch {
      setErrorMessage('Enter an amount greater than zero.');
      return;
    }
    if (parsedOut.amountMinor <= 0n) {
      setErrorMessage('Amount must be greater than zero.');
      return;
    }

    if (needsManualFx) {
      try {
        parseFxRateString(fxRateInput);
      } catch {
        setErrorMessage(
          `Enter a valid FX rate (1 ${fromAccount.currency} in ${reportingCurrency}).`,
        );
        return;
      }
    }

    try {
      if (mode === 'transfer') {
        if (!toAccount || toAccount.id === fromAccount.id) {
          setErrorMessage('Choose two different accounts for a transfer.');
          return;
        }
        let inAmountMinor: bigint | undefined;
        if (isCrossCurrencyTransfer) {
          const parsedIn = parseMoneyInput(destAmountInput, toAccount.currency);
          if (parsedIn.amountMinor <= 0n) {
            setErrorMessage(`Enter the amount received in ${toAccount.currency}.`);
            return;
          }
          inAmountMinor = parsedIn.amountMinor;
        }
        createTransfer({
          fromAccountId: fromAccount.id,
          toAccountId: toAccount.id,
          outAmountMinorPositive: parsedOut.amountMinor,
          inAmountMinorPositive: inAmountMinor,
          localDate: localDate.trim(),
          description,
          notes,
          outFxRateToReporting: needsManualFx ? fxRateInput.trim() : undefined,
        });
      } else {
        if (!effectiveCategoryId) {
          setErrorMessage('Select a category.');
          return;
        }
        createCategorizedTransaction({
          type: mode,
          accountId: fromAccount.id,
          categoryId: effectiveCategoryId,
          amountMinorPositive: parsedOut.amountMinor,
          localDate: localDate.trim(),
          description,
          notes,
          fxRateToReporting: needsManualFx ? fxRateInput.trim() : undefined,
        });
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      router.back();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to save entry.');
    }
  };

  const ctaLabel =
    mode === 'expense' ? 'Save expense' : mode === 'income' ? 'Save income' : 'Save transfer';

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      {/* Mode selector + close */}
      <View style={styles.topBar}>
        <View style={styles.segmentTrack}>
          {(['expense', 'income', 'transfer'] as const).map((item) => {
            const active = mode === item;
            return (
              <Pressable
                key={item}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  setMode(item);
                  setErrorMessage(null);
                }}
                style={[styles.segmentBtn, active ? styles.segmentBtnActive : undefined]}
              >
                <Text variant="caption" tone={active ? 'primary' : 'secondary'}>
                  {item === 'expense' ? 'Expense' : item === 'income' ? 'Income' : 'Transfer'}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close"
          onPress={() => router.back()}
          style={({ pressed }) => [styles.closeBtn, pressed ? styles.closeBtnPressed : undefined]}
        >
          <X color={colors.text.primary} size={20} strokeWidth={1.75} />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Centered Amount Display */}
        <View style={styles.amountDisplayWrap}>
          <Text variant="caption" tone="tertiary">
            {mode === 'transfer' ? `Sending from ${fromAccount.name}` : fromAccount.currency}
          </Text>
          <Text variant="balanceHero" style={styles.amountText}>
            <Text variant="balanceSection" tone="secondary">
              {fromCurrencyDef.symbol}{' '}
            </Text>
            {amountInput.length > 0 ? amountInput : '0'}
          </Text>
        </View>

        {errorMessage ? (
          <Surface level="surface2" radius="sm" padding={3} style={styles.errorBanner}>
            <Text variant="subhead" tone="danger">
              {errorMessage}
            </Text>
          </Surface>
        ) : null}

        {/* Account picker */}
        <View style={styles.pickerGroup}>
          <Text variant="caption" tone="secondary">
            {mode === 'transfer' ? 'From account' : 'Account'}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            {accounts.map((acc) => {
              const selected = acc.id === fromAccount.id;
              return (
                <Pressable
                  key={acc.id}
                  accessibilityRole="button"
                  onPress={() => setAccountId(acc.id)}
                  style={[styles.chip, selected ? styles.chipActive : undefined]}
                >
                  <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                    {acc.name} ({acc.currency})
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        {/* Destination account for transfer OR Category picker for expense/income */}
        {mode === 'transfer' ? (
          <View style={styles.pickerGroup}>
            <Text variant="caption" tone="secondary">
              To account
            </Text>
            {accounts.length < 2 ? (
              <Text variant="subhead" tone="tertiary">
                Add a second account to make transfers.
              </Text>
            ) : (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                {accounts
                  .filter((a) => a.id !== fromAccount.id)
                  .map((acc) => {
                    const selected = toAccount?.id === acc.id;
                    return (
                      <Pressable
                        key={acc.id}
                        accessibilityRole="button"
                        onPress={() => setToAccountId(acc.id)}
                        style={[styles.chip, selected ? styles.chipActive : undefined]}
                      >
                        <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                          {acc.name} ({acc.currency})
                        </Text>
                      </Pressable>
                    );
                  })}
              </ScrollView>
            )}
          </View>
        ) : (
          <View style={styles.pickerGroup}>
            <Text variant="caption" tone="secondary">
              Category
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              {filteredCategories.map((cat) => {
                const selected = cat.id === effectiveCategoryId;
                return (
                  <Pressable
                    key={cat.id}
                    accessibilityRole="button"
                    onPress={() => setCategoryId(cat.id)}
                    style={[styles.chip, selected ? styles.chipActive : undefined]}
                  >
                    <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                      {cat.name}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        )}

        {/* Cross-currency transfer received amount */}
        {isCrossCurrencyTransfer && toAccount ? (
          <View style={styles.pickerGroup}>
            <Text variant="caption" tone="secondary">
              Amount received in {toAccount.name} ({toAccount.currency})
            </Text>
            <TextInput
              value={destAmountInput}
              onChangeText={setDestAmountInput}
              keyboardType="decimal-pad"
              placeholder={`0.00 ${toAccount.currency}`}
              placeholderTextColor={colors.text.tertiary}
              style={styles.textInput}
            />
          </View>
        ) : null}

        {/* Manual FX rate when needed */}
        {needsManualFx ? (
          <View style={styles.pickerGroup}>
            <Text variant="caption" tone="secondary">
              Exchange rate (1 {fromAccount.currency} in {reportingCurrency})
            </Text>
            <TextInput
              value={fxRateInput}
              onChangeText={setFxRateInput}
              keyboardType="decimal-pad"
              placeholder="e.g. 279.5"
              placeholderTextColor={colors.text.tertiary}
              style={styles.textInput}
            />
          </View>
        ) : null}

        {/* Date + Description */}
        <View style={styles.metaRow}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setLocalDate(todayIso)}
            style={[styles.chip, localDate === todayIso ? styles.chipActive : undefined]}
          >
            <Text variant="caption" tone={localDate === todayIso ? 'accent' : 'secondary'}>
              Today
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setLocalDate(yesterdayIso)}
            style={[styles.chip, localDate === yesterdayIso ? styles.chipActive : undefined]}
          >
            <Text variant="caption" tone={localDate === yesterdayIso ? 'accent' : 'secondary'}>
              Yesterday
            </Text>
          </Pressable>
          <TextInput
            value={localDate}
            onChangeText={setLocalDate}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={colors.text.tertiary}
            style={styles.dateInput}
          />
        </View>

        <TextInput
          value={description}
          onChangeText={setDescription}
          placeholder="Description or merchant (optional)"
          placeholderTextColor={colors.text.tertiary}
          style={styles.textInput}
        />

        <TextInput
          value={notes}
          onChangeText={setNotes}
          placeholder="Note (optional)"
          placeholderTextColor={colors.text.tertiary}
          style={styles.textInput}
        />
      </ScrollView>

      {/* Lower thumb zone: custom numeric keypad + primary save CTA */}
      <View style={styles.keypadArea}>
        <View style={styles.keypadGrid}>
          {KEYPAD_ROWS.map((row, rowIdx) => (
            <View key={rowIdx} style={styles.keypadRow}>
              {row.map((key) => (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityLabel={key === 'BACKSPACE' ? 'Delete digit' : key}
                  onPress={() => handleKeypadPress(key)}
                  style={({ pressed }) => [
                    styles.keypadKey,
                    pressed ? styles.keypadKeyPressed : undefined,
                  ]}
                >
                  {key === 'BACKSPACE' ? (
                    <Delete color={colors.text.primary} size={20} strokeWidth={1.75} />
                  ) : (
                    <Text variant="screenTitle">{key}</Text>
                  )}
                </Pressable>
              ))}
            </View>
          ))}
        </View>

        <Button
          label={ctaLabel}
          variant="primary"
          onPress={handleSave}
          disabled={mode === 'transfer' && accounts.length < 2}
          fullWidth
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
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
    gap: spacing[3],
  },
  segmentTrack: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.pill,
    padding: 4,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentBtnActive: {
    backgroundColor: colors.bg.surface3,
  },
  closeBtn: {
    width: layout.minTouchTarget,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeBtnPressed: {
    backgroundColor: colors.bg.surface3,
  },
  emptyWrap: {
    flex: 1,
    padding: spacing[4],
    justifyContent: 'center',
  },
  emptyCard: {
    gap: spacing[3],
  },
  scrollContent: {
    paddingHorizontal: spacing[4],
    paddingBottom: spacing[4],
    gap: spacing[3],
  },
  amountDisplayWrap: {
    alignItems: 'center',
    paddingVertical: spacing[3],
    gap: spacing[1],
  },
  amountText: {
    textAlign: 'center',
  },
  errorBanner: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.semantic.danger,
  },
  pickerGroup: {
    gap: spacing[2],
  },
  chipRow: {
    gap: spacing[2],
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    justifyContent: 'center',
  },
  chipActive: {
    backgroundColor: colors.accent.subtle,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  dateInput: {
    flex: 1,
    minHeight: 36,
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.sm,
    paddingHorizontal: spacing[3],
    ...typography.caption,
    color: colors.text.primary,
  },
  textInput: {
    minHeight: layout.minTouchTarget - 4,
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.sm,
    paddingHorizontal: spacing[3],
    ...typography.body,
    color: colors.text.primary,
  },
  keypadArea: {
    backgroundColor: colors.bg.surface1,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border.hairline,
    paddingHorizontal: spacing[4],
    paddingTop: spacing[3],
    paddingBottom: spacing[3],
    gap: spacing[3],
  },
  keypadGrid: {
    gap: spacing[2],
  },
  keypadRow: {
    flexDirection: 'row',
    gap: spacing[2],
  },
  keypadKey: {
    flex: 1,
    minHeight: 48,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keypadKeyPressed: {
    backgroundColor: colors.bg.surface3,
  },
});
