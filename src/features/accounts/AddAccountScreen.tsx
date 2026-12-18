import { useThemedStyles } from "@/ui/theme";
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Switch, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { parseFxRateString, type CurrencyCode } from '@/core/currency';
import { parseMoneyInput } from '@/core/money';
import type { AccountKind } from '@/domain/transactions';
import { useFinance } from '@/features/finance/FinanceProvider';
import { formatAccountKindLabel } from '@/features/finance/formatters';
import { Button, KeyboardAwareScrollView, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

const ACCOUNT_KINDS: readonly AccountKind[] = [
  'bank',
  'mobile_wallet',
  'cash',
  'savings',
  'credit_card',
  'investment',
  'loan',
  'other',
];

const POPULAR_CURRENCIES: readonly CurrencyCode[] = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR'];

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

export function AddAccountScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const { snapshot, createAccount } = useFinance();

  const [name, setName] = useState('');
  const [kind, setKind] = useState<AccountKind>('bank');
  const [currency, setCurrency] = useState<CurrencyCode>(
    snapshot?.ledger.reportingCurrency ?? 'PKR',
  );
  const [institution, setInstitution] = useState('');
  const [openingBalanceText, setOpeningBalanceText] = useState('');
  const [creditLimitText, setCreditLimitText] = useState('');
  const [billingDayText, setBillingDayText] = useState('');
  const [dueDayText, setDueDayText] = useState('');
  const [includeInNetWorth, setIncludeInNetWorth] = useState(true);
  const [notes, setNotes] = useState('');
  const [fxRateText, setFxRateText] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const reportingCurrency = snapshot?.ledger.reportingCurrency ?? 'PKR';
  const isCreditCard = kind === 'credit_card';
  const isLiability = kind === 'credit_card' || kind === 'loan';
  const needsFx = currency !== reportingCurrency && openingBalanceText.trim().length > 0;

  const handleSave = () => {
    setErrorMessage(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 60) {
      setErrorMessage('Enter an account name (1 to 60 characters).');
      return;
    }

    let openingMinor = 0n;
    if (openingBalanceText.trim().length > 0) {
      try {
        const parsed = parseMoneyInput(openingBalanceText, currency);
        // For credit cards & loans, a positive user-entered "balance owed" is stored as a negative ledger balance.
        openingMinor =
          isLiability && parsed.amountMinor > 0n ? -parsed.amountMinor : parsed.amountMinor;
      } catch {
        setErrorMessage(
          `Enter a valid ${currency} ${isLiability ? 'balance owed' : 'opening balance'}.`,
        );
        return;
      }
    }

    let creditLimitMinor: bigint | null = null;
    let billingCycleDay: number | null = null;
    let paymentDueDay: number | null = null;

    if (isCreditCard) {
      if (creditLimitText.trim().length > 0) {
        try {
          const parsedLimit = parseMoneyInput(creditLimitText, currency);
          if (parsedLimit.amountMinor < 0n) {
            setErrorMessage('Credit limit cannot be negative.');
            return;
          }
          creditLimitMinor = parsedLimit.amountMinor;
        } catch {
          setErrorMessage(`Enter a valid ${currency} credit limit.`);
          return;
        }
      }
      try {
        billingCycleDay = parseOptionalDay(billingDayText, 'Statement day');
        paymentDueDay = parseOptionalDay(dueDayText, 'Payment due day');
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Invalid billing schedule day.');
        return;
      }
    }

    if (openingMinor !== 0n && currency !== reportingCurrency) {
      try {
        parseFxRateString(fxRateText);
      } catch {
        setErrorMessage(`Enter an exchange rate (1 ${currency} in ${reportingCurrency}).`);
        return;
      }
    }

    try {
      createAccount({
        name: trimmedName,
        kind,
        currency,
        institution: institution.trim() || null,
        includeInNetWorth,
        creditLimitMinor,
        billingCycleDay,
        paymentDueDay,
        notes: notes.trim() || null,
        openingBalanceMinor: openingMinor,
        fxRateToReporting:
          openingMinor !== 0n && currency !== reportingCurrency ? fxRateText.trim() : undefined,
      });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      router.back();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to create account.');
    }
  };

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Text variant="screenTitle">New account</Text>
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
        {errorMessage ? (
          <Surface level="surface2" radius="sm" padding={3} style={styles.errorBanner}>
            <Text variant="subhead" tone="danger">
              {errorMessage}
            </Text>
          </Surface>
        ) : null}

        <View style={styles.fieldGroup}>
          <Text variant="caption" tone="secondary">
            Account name
          </Text>
          <TextInput
            value={name}
            onChangeText={setName}
            placeholder={
              isCreditCard ? 'e.g. HBL Visa, Alfalah Platinum' : 'e.g. Meezan Bank, JazzCash'
            }
            placeholderTextColor={colors.text.tertiary}
            style={styles.textInput}
            autoFocus
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text variant="caption" tone="secondary">
            Type
          </Text>
          <View style={styles.chipWrap}>
            {ACCOUNT_KINDS.map((k) => {
              const selected = kind === k;
              return (
                <Pressable
                  key={k}
                  accessibilityRole="button"
                  onPress={() => setKind(k)}
                  style={[styles.chip, selected ? styles.chipActive : undefined]}
                >
                  <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                    {formatAccountKindLabel(k)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.fieldGroup}>
          <Text variant="caption" tone="secondary">
            Currency
          </Text>
          <View style={styles.chipWrap}>
            {POPULAR_CURRENCIES.map((code) => {
              const selected = currency === code;
              return (
                <Pressable
                  key={code}
                  accessibilityRole="button"
                  onPress={() => setCurrency(code)}
                  style={[styles.chip, selected ? styles.chipActive : undefined]}
                >
                  <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                    {code}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {isCreditCard ? (
          <>
            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Credit limit ({currency}, optional)
              </Text>
              <TextInput
                value={creditLimitText}
                onChangeText={setCreditLimitText}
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
                  value={billingDayText}
                  onChangeText={setBillingDayText}
                  keyboardType="number-pad"
                  placeholder="e.g. 5"
                  placeholderTextColor={colors.text.tertiary}
                  style={styles.textInput}
                />
              </View>
              <View style={styles.dayField}>
                <Text variant="caption" tone="secondary">
                  Payment due day (1–28)
                </Text>
                <TextInput
                  value={dueDayText}
                  onChangeText={setDueDayText}
                  keyboardType="number-pad"
                  placeholder="e.g. 25"
                  placeholderTextColor={colors.text.tertiary}
                  style={styles.textInput}
                />
              </View>
            </View>
          </>
        ) : null}

        <View style={styles.fieldGroup}>
          <Text variant="caption" tone="secondary">
            {isLiability
              ? `Current balance owed (${currency}, optional)`
              : `Opening balance (${currency}, optional)`}
          </Text>
          <TextInput
            value={openingBalanceText}
            onChangeText={setOpeningBalanceText}
            keyboardType="decimal-pad"
            placeholder="0"
            placeholderTextColor={colors.text.tertiary}
            style={styles.textInput}
          />
          <Text variant="caption" tone="tertiary">
            {isLiability
              ? 'Entered as a positive debt owed. Reduces net worth without counting as monthly spending.'
              : 'Opening balances set your starting balance and do not count as monthly income.'}
          </Text>
        </View>

        {needsFx ? (
          <View style={styles.fieldGroup}>
            <Text variant="caption" tone="secondary">
              Exchange rate (1 {currency} in {reportingCurrency})
            </Text>
            <TextInput
              value={fxRateText}
              onChangeText={setFxRateText}
              keyboardType="decimal-pad"
              placeholder="e.g. 279.5"
              placeholderTextColor={colors.text.tertiary}
              style={styles.textInput}
            />
          </View>
        ) : null}

        <View style={styles.fieldGroup}>
          <Text variant="caption" tone="secondary">
            Institution (optional)
          </Text>
          <TextInput
            value={institution}
            onChangeText={setInstitution}
            placeholder="Bank or provider name"
            placeholderTextColor={colors.text.tertiary}
            style={styles.textInput}
          />
        </View>

        <View style={styles.switchRow}>
          <View style={styles.switchLabelWrap}>
            <Text variant="body">Include in net worth</Text>
            <Text variant="caption" tone="tertiary">
              Counts this account in your total balance
            </Text>
          </View>
          <Switch
            value={includeInNetWorth}
            onValueChange={setIncludeInNetWorth}
            trackColor={{ false: colors.bg.surface4, true: colors.accent.subtle }}
            thumbColor={includeInNetWorth ? colors.accent.primary : colors.text.tertiary}
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text variant="caption" tone="secondary">
            Notes (optional)
          </Text>
          <TextInput
            value={notes}
            onChangeText={setNotes}
            placeholder="Optional notes"
            placeholderTextColor={colors.text.tertiary}
            style={styles.textInput}
          />
        </View>

        <View style={styles.submitWrap}>
          <Button label="Save account" variant="primary" onPress={handleSave} fullWidth />
        </View>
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
  scrollContent: {
    paddingHorizontal: spacing[4],
    paddingTop: spacing[2],
    paddingBottom: spacing[8],
    gap: spacing[4],
  },
  errorBanner: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.semantic.danger,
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
    ...typography.body,
    color: colors.text.primary,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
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
  submitWrap: {
    marginTop: spacing[2],
  },
  });
}
