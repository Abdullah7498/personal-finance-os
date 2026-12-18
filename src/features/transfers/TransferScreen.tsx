import { useThemedStyles } from "@/ui/theme";
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ArrowDown, ArrowLeftRight, Delete, X } from 'lucide-react-native';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { computeImpliedTransferFxRate, getCurrency, parseFxRateString } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import { formatUtcDateToIso, shiftIsoDate } from '@/data/localRuntime';
import { useFinance } from '@/features/finance/FinanceProvider';
import { Button, KeyboardAwareScrollView, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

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

function formatPlainInputFromMinor(
  amountMinor: bigint,
  currency: ReturnType<typeof getCurrency>['code'],
): string {
  const parts = formatMoneyParts(createMoney(amountMinor, currency), {
    currencyDisplay: 'none',
    grouping: 'intl',
    hideZeroMinor: true,
  });
  return parts.formatted.replace(/,/g, '');
}

export function TransferScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const params = useLocalSearchParams<{
    fromAccountId?: string;
    toAccountId?: string;
    suggestedAmountMinor?: string;
  }>();
  const { snapshot, createTransfer } = useFinance();
  const [softKeyboardOpen, setSoftKeyboardOpen] = useState(false);

  useEffect(() => {
    if (typeof Keyboard?.addListener !== 'function') {
      return;
    }
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, () => setSoftKeyboardOpen(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setSoftKeyboardOpen(false));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const activeItems = useMemo(() => snapshot?.accounts ?? [], [snapshot]);
  const initialToId =
    typeof params.toAccountId === 'string' &&
    activeItems.some((a) => a.account.id === params.toAccountId)
      ? (params.toAccountId as Uuid)
      : null;

  const initialFromId = useMemo<Uuid | null>(() => {
    if (
      typeof params.fromAccountId === 'string' &&
      activeItems.some((a) => a.account.id === params.fromAccountId) &&
      params.fromAccountId !== initialToId
    ) {
      return params.fromAccountId as Uuid;
    }
    // Prefer an active asset account as the default source when paying a credit card.
    const preferredAsset = activeItems.find(
      (a) => a.accountClass === 'asset' && a.account.id !== initialToId,
    );
    if (preferredAsset) return preferredAsset.account.id;
    const anyOther = activeItems.find((a) => a.account.id !== initialToId);
    return anyOther?.account.id ?? null;
  }, [activeItems, params.fromAccountId, initialToId]);

  const [todayIso] = useState(() => formatUtcDateToIso(Date.now()));
  const yesterdayIso = shiftIsoDate(todayIso, -1);

  const [userFromId, setUserFromId] = useState<Uuid | null>(null);
  const [userToId, setUserToId] = useState<Uuid | null>(null);
  const [userAmountInput, setUserAmountInput] = useState<string | null>(null);
  const [destAmountInput, setDestAmountInput] = useState('');
  const [outFxRateInput, setOutFxRateInput] = useState('');
  const [localDate, setLocalDate] = useState(todayIso);
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (!snapshot) {
    return null;
  }

  if (activeItems.length < 2) {
    return (
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.topBar}>
          <Text variant="screenTitle">Transfer</Text>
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
            <Text variant="sectionTitle">Add a second account</Text>
            <Text variant="subhead" tone="secondary">
              Transfers require at least two active accounts. Create another bank, wallet, cash, or
              credit card account first.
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

  const effectiveFromId = userFromId ?? initialFromId;
  const effectiveToId = userToId ?? initialToId;

  const fromItem = activeItems.find((a) => a.account.id === effectiveFromId) ?? activeItems[0]!;
  const toItem =
    activeItems.find(
      (a) => a.account.id === effectiveToId && a.account.id !== fromItem.account.id,
    ) ?? activeItems.find((a) => a.account.id !== fromItem.account.id)!;

  const fromAcc = fromItem.account;
  const toAcc = toItem.account;
  const fromCurrDef = getCurrency(fromAcc.currency);
  const defaultSuggestedInput =
    typeof params.suggestedAmountMinor === 'string' &&
    /^[1-9]\d*$/.test(params.suggestedAmountMinor) &&
    initialToId === toAcc.id &&
    fromAcc.currency === toAcc.currency
      ? formatPlainInputFromMinor(BigInt(params.suggestedAmountMinor), fromAcc.currency)
      : '';
  const amountInput = userAmountInput ?? defaultSuggestedInput;
  const reportingCurrency = snapshot.ledger.reportingCurrency;
  const isCrossCurrency = fromAcc.currency !== toAcc.currency;
  const isCardPayoff = toAcc.kind === 'credit_card';
  const needsManualOutFx =
    fromAcc.currency !== reportingCurrency && toAcc.currency !== reportingCurrency;

  const cardOwedMinor =
    isCardPayoff && toItem.creditCard ? toItem.creditCard.amountOwed.amountMinor : 0n;
  const canQuickPayFull = isCardPayoff && cardOwedMinor > 0n && fromAcc.currency === toAcc.currency;

  // Live implied FX rate preview for cross-currency transfers (pure bigint domain math)
  let impliedRateLabel: string | null = null;
  if (isCrossCurrency && amountInput.trim().length > 0 && destAmountInput.trim().length > 0) {
    try {
      const outM = parseMoneyInput(amountInput, fromAcc.currency);
      const inM = parseMoneyInput(destAmountInput, toAcc.currency);
      if (outM.amountMinor > 0n && inM.amountMinor > 0n) {
        if (fromAcc.currency === reportingCurrency) {
          const implied = computeImpliedTransferFxRate(inM, outM, localDate);
          impliedRateLabel = `Implied rate: 1 ${toAcc.currency} = ${implied.rate} ${fromAcc.currency}`;
        } else if (toAcc.currency === reportingCurrency) {
          const implied = computeImpliedTransferFxRate(outM, inM, localDate);
          impliedRateLabel = `Implied rate: 1 ${fromAcc.currency} = ${implied.rate} ${toAcc.currency}`;
        } else {
          const implied = computeImpliedTransferFxRate(outM, inM, localDate);
          impliedRateLabel = `Cross rate: 1 ${fromAcc.currency} = ${implied.rate} ${toAcc.currency}`;
        }
      }
    } catch {
      impliedRateLabel = null;
    }
  }

  const handleSwap = () => {
    void Haptics.selectionAsync();
    setUserFromId(toAcc.id);
    setUserToId(fromAcc.id);
    setErrorMessage(null);
  };

  const handleKeypadPress = (key: string) => {
    void Haptics.selectionAsync();
    setErrorMessage(null);
    setUserAmountInput(appendKeypadChar(amountInput, key, fromCurrDef.minorUnit));
  };

  const handleSave = () => {
    setErrorMessage(null);
    if (fromAcc.id === toAcc.id) {
      setErrorMessage('Source and destination accounts must be different.');
      return;
    }
    if (!isValidIsoLocalDate(localDate.trim())) {
      setErrorMessage('Enter a valid date in YYYY-MM-DD format.');
      return;
    }

    let parsedOut;
    try {
      parsedOut = parseMoneyInput(amountInput, fromAcc.currency);
    } catch {
      setErrorMessage('Enter a transfer amount greater than zero.');
      return;
    }
    if (parsedOut.amountMinor <= 0n) {
      setErrorMessage('Transfer amount must be greater than zero.');
      return;
    }

    let inAmountMinor: bigint | undefined;
    if (isCrossCurrency) {
      try {
        const parsedIn = parseMoneyInput(destAmountInput, toAcc.currency);
        if (parsedIn.amountMinor <= 0n) {
          setErrorMessage(`Enter the ${toAcc.currency} amount received in ${toAcc.name}.`);
          return;
        }
        inAmountMinor = parsedIn.amountMinor;
      } catch {
        setErrorMessage(`Enter a valid ${toAcc.currency} destination amount.`);
        return;
      }
    }

    if (needsManualOutFx) {
      try {
        parseFxRateString(outFxRateInput);
      } catch {
        setErrorMessage(`Enter an exchange rate (1 ${fromAcc.currency} in ${reportingCurrency}).`);
        return;
      }
    }

    try {
      const defaultDesc = isCardPayoff ? `${toAcc.name} payment` : null;
      createTransfer({
        fromAccountId: fromAcc.id,
        toAccountId: toAcc.id,
        outAmountMinorPositive: parsedOut.amountMinor,
        inAmountMinorPositive: inAmountMinor,
        localDate: localDate.trim(),
        description: description.trim() || defaultDesc,
        notes,
        outFxRateToReporting: needsManualOutFx ? outFxRateInput.trim() : undefined,
      });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      router.back();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to save transfer.');
    }
  };

  const fromBalLabel = formatMoneyParts(fromItem.balance.totalBalance).formatted;
  const toBalLabel =
    isCardPayoff && toItem.creditCard
      ? `${formatMoneyParts(toItem.creditCard.amountOwed).formatted} owed`
      : formatMoneyParts(toItem.balance.totalBalance).formatted;

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <View style={styles.titleWrap}>
          <ArrowLeftRight color={colors.semantic.transfer} size={20} strokeWidth={2} />
          <Text variant="screenTitle">{isCardPayoff ? 'Pay card' : 'Transfer'}</Text>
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

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Centered Amount Hero */}
        <View style={styles.amountHero}>
          <Text variant="caption" tone="tertiary">
            Sending from {fromAcc.name} ({fromBalLabel})
          </Text>
          <Text variant="balanceHero" style={styles.amountText}>
            <Text variant="balanceSection" tone="secondary">
              {fromCurrDef.symbol}{' '}
            </Text>
            {amountInput.length > 0 ? amountInput : '0'}
          </Text>

          {canQuickPayFull ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                void Haptics.selectionAsync();
                setUserAmountInput(formatPlainInputFromMinor(cardOwedMinor, fromAcc.currency));
              }}
              style={styles.quickPayPill}
            >
              <Text variant="caption" tone="accent">
                Pay full balance (
                {formatMoneyParts(createMoney(cardOwedMinor, toAcc.currency)).formatted})
              </Text>
            </Pressable>
          ) : null}
        </View>

        {errorMessage ? (
          <Surface level="surface2" radius="sm" padding={3} style={styles.errorBanner}>
            <Text variant="subhead" tone="danger">
              {errorMessage}
            </Text>
          </Surface>
        ) : null}

        {/* From -> To Selector Card */}
        <Surface level="surface1" radius="md" padding={4} style={styles.routeCard}>
          <View style={styles.pickerBlock}>
            <View style={styles.pickerLabelRow}>
              <Text variant="caption" tone="secondary">
                From
              </Text>
              <Text variant="caption" tone="tertiary">
                {fromBalLabel}
              </Text>
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              {activeItems.map(({ account }) => {
                const selected = account.id === fromAcc.id;
                return (
                  <Pressable
                    key={account.id}
                    accessibilityRole="button"
                    onPress={() => {
                      setUserFromId(account.id);
                      if (account.id === toAcc.id) {
                        const fallback = activeItems.find((a) => a.account.id !== account.id);
                        if (fallback) setUserToId(fallback.account.id);
                      }
                    }}
                    style={[styles.chip, selected ? styles.chipActive : undefined]}
                  >
                    <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                      {account.name} ({account.currency})
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          <View style={styles.swapRow}>
            <View style={styles.swapLine} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Swap source and destination accounts"
              onPress={handleSwap}
              style={({ pressed }) => [
                styles.swapBtn,
                pressed ? styles.closeBtnPressed : undefined,
              ]}
            >
              <ArrowDown color={colors.semantic.transfer} size={15} strokeWidth={2.2} />
            </Pressable>
            <View style={styles.swapLine} />
          </View>

          <View style={styles.pickerBlock}>
            <View style={styles.pickerLabelRow}>
              <Text variant="caption" tone="secondary">
                To
              </Text>
              <Text
                variant="caption"
                tone={isCardPayoff && cardOwedMinor > 0n ? 'warning' : 'tertiary'}
              >
                {toBalLabel}
              </Text>
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              {activeItems
                .filter((item) => item.account.id !== fromAcc.id)
                .map(({ account }) => {
                  const selected = account.id === toAcc.id;
                  return (
                    <Pressable
                      key={account.id}
                      accessibilityRole="button"
                      onPress={() => setUserToId(account.id)}
                      style={[styles.chip, selected ? styles.chipActive : undefined]}
                    >
                      <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                        {account.name} ({account.currency})
                      </Text>
                    </Pressable>
                  );
                })}
            </ScrollView>
          </View>
        </Surface>

        {/* Cross-currency destination amount & live implied FX readout */}
        {isCrossCurrency ? (
          <View style={styles.fieldGroup}>
            <Text variant="caption" tone="secondary">
              Amount received in {toAcc.name} ({toAcc.currency})
            </Text>
            <TextInput
              value={destAmountInput}
              onChangeText={setDestAmountInput}
              keyboardType="decimal-pad"
              placeholder={`0.00 ${toAcc.currency}`}
              placeholderTextColor={colors.text.tertiary}
              accessibilityLabel={`Amount received in ${toAcc.currency}`}
              style={styles.textInput}
            />
            {impliedRateLabel ? (
              <Text variant="caption" tone="transfer">
                {impliedRateLabel}
              </Text>
            ) : null}
          </View>
        ) : null}

        {needsManualOutFx ? (
          <View style={styles.fieldGroup}>
            <Text variant="caption" tone="secondary">
              Reporting FX rate (1 {fromAcc.currency} in {reportingCurrency})
            </Text>
            <TextInput
              value={outFxRateInput}
              onChangeText={setOutFxRateInput}
              keyboardType="decimal-pad"
              placeholder="e.g. 279.5"
              placeholderTextColor={colors.text.tertiary}
              style={styles.textInput}
            />
          </View>
        ) : null}

        {/* Date + Note */}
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
          placeholder={
            isCardPayoff ? `${toAcc.name} payment (optional)` : 'Transfer note (optional)'
          }
          placeholderTextColor={colors.text.tertiary}
          style={styles.textInput}
        />

        <TextInput
          value={notes}
          onChangeText={setNotes}
          placeholder="Additional details (optional)"
          placeholderTextColor={colors.text.tertiary}
          style={styles.textInput}
        />

        <Text variant="caption" tone="tertiary" style={styles.invariantNote}>
          Internal transfers move funds between accounts and never count as monthly income or
          spending.
        </Text>
      </KeyboardAwareScrollView>

      {/* Lower thumb zone: numeric keypad + primary CTA */}
      <View style={styles.keypadArea}>
        {!softKeyboardOpen ? (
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
        ) : null}

        <Button
          label={isCardPayoff ? 'Record card payment' : 'Save transfer'}
          variant="primary"
          onPress={handleSave}
          fullWidth
        />
      </View>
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
  },
  titleWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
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
  amountHero: {
    alignItems: 'center',
    paddingVertical: spacing[2],
    gap: spacing[1],
  },
  amountText: {
    textAlign: 'center',
  },
  quickPayPill: {
    marginTop: spacing[1],
    paddingHorizontal: spacing[3],
    paddingVertical: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
  },
  errorBanner: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.semantic.danger,
  },
  routeCard: {
    gap: spacing[3],
  },
  pickerBlock: {
    gap: spacing[2],
  },
  pickerLabelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  chipRow: {
    gap: spacing[2],
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
    justifyContent: 'center',
  },
  chipActive: {
    backgroundColor: colors.accent.subtle,
  },
  swapRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  swapLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border.hairline,
  },
  swapBtn: {
    width: 34,
    height: 34,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fieldGroup: {
    gap: spacing[2],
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
  invariantNote: {
    paddingHorizontal: spacing[1],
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
    minHeight: 46,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keypadKeyPressed: {
    backgroundColor: colors.bg.surface3,
  },
  });
}
