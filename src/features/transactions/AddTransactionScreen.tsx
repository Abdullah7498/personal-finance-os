import { useThemedStyles } from '@/ui/theme';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import {
  Camera,
  Check,
  Delete,
  Image as ImageIcon,
  Layers,
  Plus,
  ReceiptText,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { getCurrency, parseFxRateString, type CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney, formatMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import { formatUtcDateToIso, shiftIsoDate } from '@/data/localRuntime';
import {
  computeEvenSplitLegAmounts,
  computeFillRemainingForLeg,
  evaluateSplitTenderLegs,
  type SplitTenderLegInput,
} from '@/domain/transactions';
import { useFinance } from '@/features/finance/FinanceProvider';
import { formatAccountKindLabel } from '@/features/finance/formatters';
import { ReceiptViewerModal } from '@/features/receipts/ReceiptViewerModal';
import {
  formatReceiptFileSize,
  hasAnyReceiptSuggestion,
  type StagedReceipt,
} from '@/features/receipts/receiptWorkflow';
import { Button, KeyboardAwareScrollView, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

type EntryMode = 'expense' | 'income' | 'transfer';

interface SplitLegDraft {
  readonly key: string;
  readonly accountId: Uuid;
  readonly amountText: string;
}

function tryParsePositiveMinor(text: string, currency: CurrencyCode): bigint | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = parseMoneyInput(trimmed, currency);
    return parsed.amountMinor > 0n ? parsed.amountMinor : null;
  } catch {
    return null;
  }
}

function minorToEditableString(minor: bigint, currency: CurrencyCode): string {
  const parts = formatMoneyParts(createMoney(minor, currency), {
    currencyDisplay: 'none',
    grouping: 'intl',
    hideZeroMinor: true,
  });
  return parts.formatted.replace(/,/g, '');
}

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
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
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
  const params = useLocalSearchParams<{ type?: string; accountId?: string }>();
  const {
    snapshot,
    createCategorizedTransaction,
    createTransfer,
    captureAndScanReceipt,
    discardStagedReceipt,
    attachReceiptToTransaction,
  } = useFinance();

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
  const [saving, setSaving] = useState(false);

  // Track whether the user manually edited fields so OCR suggestions NEVER silently overwrite user edits
  const [amountEditedByUser, setAmountEditedByUser] = useState(false);
  const [descriptionEditedByUser, setDescriptionEditedByUser] = useState(false);
  const [dateEditedByUser, setDateEditedByUser] = useState(false);

  // Offline receipt staging + on-device OCR suggestion state
  const [stagedReceipt, setStagedReceipt] = useState<StagedReceipt | null>(null);
  const [scanningReceipt, setScanningReceipt] = useState(false);
  const [receiptBanner, setReceiptBanner] = useState<string | null>(null);
  const [viewerVisible, setViewerVisible] = useState(false);
  const stagedUriRef = useRef<string | null>(null);

  // Split-tender / multi-account payment state (Expense & Income only)
  const [splitEnabled, setSplitEnabled] = useState(false);
  const [splitLegs, setSplitLegs] = useState<readonly SplitLegDraft[]>([]);
  const legKeySeqRef = useRef(1);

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
  const reportingCurrency = snapshot.ledger.reportingCurrency;

  // Determine currency eligible for multi-account split-tender (>= 2 active accounts in same currency)
  const sameCurrencyAsSelected = accounts.filter((a) => a.currency === fromAccount.currency);
  const reportingCurrencyAccounts = accounts.filter((a) => a.currency === reportingCurrency);
  let splitCurrency: CurrencyCode | null = null;
  if (sameCurrencyAsSelected.length >= 2) {
    splitCurrency = fromAccount.currency;
  } else if (reportingCurrencyAccounts.length >= 2) {
    splitCurrency = reportingCurrency;
  } else {
    const countsByCur = new Map<CurrencyCode, number>();
    for (const acc of accounts) {
      countsByCur.set(acc.currency, (countsByCur.get(acc.currency) ?? 0) + 1);
    }
    for (const [cur, count] of countsByCur.entries()) {
      if (count >= 2) {
        splitCurrency = cur;
        break;
      }
    }
  }
  const eligibleSplitAccounts = splitCurrency
    ? accounts.filter((a) => a.currency === splitCurrency)
    : [];
  const canSplitAcrossAccounts = mode !== 'transfer' && eligibleSplitAccounts.length >= 2;
  const activeSplitMode = canSplitAcrossAccounts && splitEnabled;

  const activeCurrency: CurrencyCode =
    activeSplitMode && splitCurrency ? splitCurrency : fromAccount.currency;
  const fromCurrencyDef = getCurrency(activeCurrency);
  const isCrossCurrencyTransfer =
    mode === 'transfer' && toAccount !== null && fromAccount.currency !== toAccount.currency;
  const needsManualFx =
    (mode !== 'transfer' && activeCurrency !== reportingCurrency) ||
    (mode === 'transfer' &&
      toAccount !== null &&
      fromAccount.currency !== reportingCurrency &&
      toAccount.currency !== reportingCurrency);

  const parsedTotalMinor = tryParsePositiveMinor(amountInput, activeCurrency);
  const parsedSplitLegInputs: readonly SplitTenderLegInput[] = activeSplitMode
    ? splitLegs.map((leg) => ({
        accountId: leg.accountId,
        amountMinor: tryParsePositiveMinor(leg.amountText, activeCurrency),
      }))
    : [];
  const splitEvaluation = activeSplitMode
    ? evaluateSplitTenderLegs(parsedTotalMinor, parsedSplitLegInputs)
    : null;

  const handleToggleSplitMode = (nextEnabled: boolean) => {
    setErrorMessage(null);
    if (!nextEnabled) {
      setSplitEnabled(false);
      return;
    }
    if (eligibleSplitAccounts.length < 2) {
      return;
    }
    const firstAcc =
      eligibleSplitAccounts.find((a) => a.id === fromAccount.id) ?? eligibleSplitAccounts[0]!;
    const secondAcc = eligibleSplitAccounts.find((a) => a.id !== firstAcc.id)!;
    const key1 = `leg-${legKeySeqRef.current++}`;
    const key2 = `leg-${legKeySeqRef.current++}`;
    setSplitLegs([
      { key: key1, accountId: firstAcc.id, amountText: '' },
      { key: key2, accountId: secondAcc.id, amountText: '' },
    ]);
    setSplitEnabled(true);
    void Haptics.selectionAsync();
  };

  const handleUpdateLegAccount = (legKey: string, nextAccountId: Uuid) => {
    setErrorMessage(null);
    setSplitLegs((prev) =>
      prev.map((leg) => (leg.key === legKey ? { ...leg, accountId: nextAccountId } : leg)),
    );
  };

  const handleUpdateLegAmount = (legKey: string, nextAmountText: string) => {
    setErrorMessage(null);
    setSplitLegs((prev) =>
      prev.map((leg) => (leg.key === legKey ? { ...leg, amountText: nextAmountText } : leg)),
    );
  };

  const handleAddSplitLeg = () => {
    setErrorMessage(null);
    const usedIds = new Set(splitLegs.map((l) => l.accountId));
    const nextAcc =
      eligibleSplitAccounts.find((a) => !usedIds.has(a.id)) ?? eligibleSplitAccounts[0];
    if (!nextAcc) return;
    const nextKey = `leg-${legKeySeqRef.current++}`;
    setSplitLegs((prev) => [...prev, { key: nextKey, accountId: nextAcc.id, amountText: '' }]);
    void Haptics.selectionAsync();
  };

  const handleRemoveSplitLeg = (legKey: string) => {
    if (splitLegs.length <= 2) return;
    setErrorMessage(null);
    setSplitLegs((prev) => prev.filter((leg) => leg.key !== legKey));
    void Haptics.selectionAsync();
  };

  const handleSplitEvenly = () => {
    if (!parsedTotalMinor || parsedTotalMinor <= 0n || splitLegs.length < 2) return;
    const evenAmounts = computeEvenSplitLegAmounts(parsedTotalMinor, splitLegs.length);
    setSplitLegs((prev) =>
      prev.map((leg, idx) => ({
        ...leg,
        amountText: minorToEditableString(evenAmounts[idx]!, activeCurrency),
      })),
    );
    setErrorMessage(null);
    void Haptics.selectionAsync();
  };

  const handleFillRemainingForLeg = (legIndex: number) => {
    const restMinor = computeFillRemainingForLeg(parsedTotalMinor, parsedSplitLegInputs, legIndex);
    if (restMinor <= 0n) return;
    const target = splitLegs[legIndex];
    if (!target) return;
    handleUpdateLegAmount(target.key, minorToEditableString(restMinor, activeCurrency));
    void Haptics.selectionAsync();
  };

  const handleClose = () => {
    const uriToDiscard = stagedUriRef.current;
    if (uriToDiscard) {
      stagedUriRef.current = null;
      void discardStagedReceipt(uriToDiscard);
    }
    router.back();
  };

  const handleKeypadPress = (key: string) => {
    void Haptics.selectionAsync();
    setErrorMessage(null);
    setAmountEditedByUser(true);
    setAmountInput((prev) => appendKeypadChar(prev, key, fromCurrencyDef.minorUnit));
  };

  const handleCaptureOrPickReceipt = async (sourceMode: 'camera' | 'library') => {
    if (scanningReceipt) return;
    setScanningReceipt(true);
    setReceiptBanner(null);
    setErrorMessage(null);

    try {
      const result = await captureAndScanReceipt(sourceMode, fromAccount.currency);
      if (result.status === 'cancelled') {
        return;
      }
      if (result.status === 'permission_denied' || result.status === 'error') {
        setReceiptBanner(result.message);
        return;
      }

      // Clean up any previously staged unattached receipt image
      const previousUri = stagedUriRef.current;
      if (previousUri && previousUri !== result.staged.localUri) {
        void discardStagedReceipt(previousUri);
      }
      stagedUriRef.current = result.staged.localUri;
      setStagedReceipt(result.staged);

      if (result.staged.ocrNotice) {
        setReceiptBanner(result.staged.ocrNotice);
      } else if (hasAnyReceiptSuggestion(result.staged.parsed)) {
        setReceiptBanner('Receipt details found. Review before saving.');
      }
      void Haptics.selectionAsync();
    } finally {
      setScanningReceipt(false);
    }
  };

  const handleRemoveStagedReceipt = () => {
    const uriToDiscard = stagedUriRef.current;
    stagedUriRef.current = null;
    setStagedReceipt(null);
    setReceiptBanner(null);
    if (uriToDiscard) {
      void discardStagedReceipt(uriToDiscard);
    }
  };

  const applyFieldSuggestion = (field: 'amount' | 'merchant' | 'date') => {
    const parsed = stagedReceipt?.parsed;
    if (!parsed) return;

    if (field === 'amount' && parsed.confidence.total === 'high' && parsed.totalInputText) {
      const nextVal = parsed.totalInputText;
      if (amountEditedByUser && amountInput.trim().length > 0 && amountInput.trim() !== nextVal) {
        Alert.alert(
          'Replace entered amount?',
          `Replace your current amount (${amountInput}) with the receipt total (${nextVal})?`,
          [
            { text: 'Keep mine', style: 'cancel' },
            {
              text: 'Replace',
              onPress: () => {
                setAmountInput(nextVal);
                setAmountEditedByUser(false);
              },
            },
          ],
        );
        return;
      }
      setAmountInput(nextVal);
      setAmountEditedByUser(false);
    }

    if (field === 'merchant' && parsed.merchant) {
      const nextMerchant = parsed.merchant;
      if (
        descriptionEditedByUser &&
        description.trim().length > 0 &&
        description.trim() !== nextMerchant
      ) {
        Alert.alert(
          'Replace description?',
          `Replace "${description.trim()}" with "${nextMerchant}" from the receipt?`,
          [
            { text: 'Keep mine', style: 'cancel' },
            {
              text: 'Replace',
              onPress: () => {
                setDescription(nextMerchant);
                setDescriptionEditedByUser(false);
              },
            },
          ],
        );
        return;
      }
      setDescription(nextMerchant);
      setDescriptionEditedByUser(false);
    }

    if (field === 'date' && parsed.date) {
      const nextDate = parsed.date;
      if (dateEditedByUser && localDate.trim() !== nextDate) {
        Alert.alert('Replace date?', `Replace ${localDate} with receipt date ${nextDate}?`, [
          { text: 'Keep mine', style: 'cancel' },
          {
            text: 'Replace',
            onPress: () => {
              setLocalDate(nextDate);
              setDateEditedByUser(false);
            },
          },
        ]);
        return;
      }
      setLocalDate(nextDate);
      setDateEditedByUser(false);
    }
  };

  const handleApplyAllSuggestions = () => {
    const parsed = stagedReceipt?.parsed;
    if (!parsed) return;

    const conflicts: string[] = [];
    if (
      parsed.confidence.total === 'high' && parsed.totalInputText &&
      amountEditedByUser &&
      amountInput.trim().length > 0 &&
      amountInput.trim() !== parsed.totalInputText
    ) {
      conflicts.push('amount');
    }
    if (
      parsed.merchant &&
      descriptionEditedByUser &&
      description.trim().length > 0 &&
      description.trim() !== parsed.merchant
    ) {
      conflicts.push('description');
    }
    if (parsed.date && dateEditedByUser && localDate.trim() !== parsed.date) {
      conflicts.push('date');
    }

    const applyUntouchedOnly = () => {
      if (parsed.confidence.total === 'high' && parsed.totalInputText && (!amountEditedByUser || amountInput.trim().length === 0)) {
        setAmountInput(parsed.totalInputText);
        setAmountEditedByUser(false);
      }
      if (parsed.merchant && (!descriptionEditedByUser || description.trim().length === 0)) {
        setDescription(parsed.merchant);
        setDescriptionEditedByUser(false);
      }
      if (parsed.date && !dateEditedByUser) {
        setLocalDate(parsed.date);
        setDateEditedByUser(false);
      }
      setReceiptBanner('Suggested fields applied — review before saving.');
      void Haptics.selectionAsync();
    };

    const applyAllIncludingOverwrite = () => {
      if (parsed.confidence.total === 'high' && parsed.totalInputText) {
        setAmountInput(parsed.totalInputText);
        setAmountEditedByUser(false);
      }
      if (parsed.merchant) {
        setDescription(parsed.merchant);
        setDescriptionEditedByUser(false);
      }
      if (parsed.date) {
        setLocalDate(parsed.date);
        setDateEditedByUser(false);
      }
      setReceiptBanner('Receipt details applied. Review before saving.');
      void Haptics.selectionAsync();
    };

    if (conflicts.length > 0) {
      Alert.alert(
        'Overwrite edited fields?',
        `You already edited ${conflicts.join(', ')}. Choose whether to keep your edits or replace them with the receipt suggestions.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Fill empty only', onPress: applyUntouchedOnly },
          { text: 'Replace all', style: 'destructive', onPress: applyAllIncludingOverwrite },
        ],
      );
      return;
    }

    applyUntouchedOnly();
  };

  const handleSave = async () => {
    if (saving) return;
    setErrorMessage(null);
    if (!isValidIsoLocalDate(localDate.trim())) {
      setErrorMessage('Enter a valid date in YYYY-MM-DD format.');
      return;
    }

    let parsedOut;
    try {
      parsedOut = parseMoneyInput(amountInput, activeCurrency);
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
        setErrorMessage(`Enter a valid FX rate (1 ${activeCurrency} in ${reportingCurrency}).`);
        return;
      }
    }

    if (activeSplitMode) {
      if (!splitEvaluation || !splitEvaluation.isValid) {
        if (splitEvaluation?.hasDuplicateAccount) {
          setErrorMessage('Choose a different account for each payment leg.');
        } else if (splitEvaluation?.hasInvalidAmount) {
          setErrorMessage('Enter an amount greater than zero for every payment leg.');
        } else if (splitEvaluation && splitEvaluation.remainingMinor > 0n) {
          setErrorMessage(
            `Allocate the remaining ${formatMoney(createMoney(splitEvaluation.remainingMinor, activeCurrency))} across accounts.`,
          );
        } else if (splitEvaluation && splitEvaluation.overAllocatedMinor > 0n) {
          setErrorMessage(
            `Split legs exceed the total by ${formatMoney(createMoney(splitEvaluation.overAllocatedMinor, activeCurrency))}.`,
          );
        } else {
          setErrorMessage('Split legs must sum exactly to the total amount.');
        }
        return;
      }
    }

    setSaving(true);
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
        if (stagedUriRef.current) {
          const orphanUri = stagedUriRef.current;
          stagedUriRef.current = null;
          void discardStagedReceipt(orphanUri);
        }
      } else {
        if (!effectiveCategoryId) {
          setErrorMessage('Select a category.');
          return;
        }
        const resolvedSplitLegs = activeSplitMode
          ? splitLegs.map((leg, idx) => ({
              accountId: leg.accountId,
              amountMinorPositive: parsedSplitLegInputs[idx]!.amountMinor!,
              fxRateToReporting: needsManualFx ? fxRateInput.trim() : undefined,
            }))
          : undefined;

        const created = createCategorizedTransaction({
          type: mode,
          accountId: resolvedSplitLegs ? resolvedSplitLegs[0]!.accountId : fromAccount.id,
          categoryId: effectiveCategoryId,
          amountMinorPositive: parsedOut.amountMinor,
          localDate: localDate.trim(),
          description,
          notes,
          source: stagedReceipt ? 'receipt' : 'manual',
          fxRateToReporting: needsManualFx ? fxRateInput.trim() : undefined,
          splitLegs: resolvedSplitLegs,
        });
        if (stagedReceipt) {
          await attachReceiptToTransaction(created.aggregate.id, stagedReceipt);
          stagedUriRef.current = null;
        }
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      router.back();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to save entry.');
    } finally {
      setSaving(false);
    }
  };

  const ctaLabel =
    mode === 'expense' ? 'Save expense' : mode === 'income' ? 'Save income' : 'Save transfer';

  const parsedSuggestion = stagedReceipt?.parsed ?? null;
  const suggestionHasData = hasAnyReceiptSuggestion(parsedSuggestion);
  const suggestedTotalFormatted =
    parsedSuggestion?.confidence.total === 'high' && parsedSuggestion.totalMinor !== null
      ? formatMoney(createMoney(parsedSuggestion.totalMinor, parsedSuggestion.currency))
      : null;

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
                  if (item === 'transfer') {
                    setSplitEnabled(false);
                  }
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
          onPress={handleClose}
          style={({ pressed }) => [styles.closeBtn, pressed ? styles.closeBtnPressed : undefined]}
        >
          <X color={colors.text.primary} size={20} strokeWidth={1.75} />
        </Pressable>
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Centered Amount Display (interactive input when split mode hides custom keypad) */}
        <View style={styles.amountDisplayWrap}>
          <Text variant="caption" tone="tertiary">
            {mode === 'transfer'
              ? `Sending from ${fromAccount.name}`
              : activeSplitMode
                ? `Total ${mode} (${activeCurrency})`
                : activeCurrency}
          </Text>
          {activeSplitMode ? (
            <View style={styles.splitTotalInputRow}>
              <Text variant="balanceSection" tone="secondary">
                {fromCurrencyDef.symbol}
              </Text>
              <TextInput
                accessibilityLabel="Total split amount"
                value={amountInput}
                onChangeText={(val) => {
                  setErrorMessage(null);
                  setAmountEditedByUser(true);
                  setAmountInput(val);
                }}
                keyboardType="decimal-pad"
                placeholder="0"
                placeholderTextColor={colors.text.tertiary}
                style={styles.splitTotalInput}
              />
            </View>
          ) : (
            <Text variant="balanceHero" style={styles.amountText}>
              <Text variant="balanceSection" tone="secondary">
                {fromCurrencyDef.symbol}{' '}
              </Text>
              {amountInput.length > 0 ? amountInput : '0'}
            </Text>
          )}
        </View>

        {errorMessage ? (
          <Surface level="surface2" radius="sm" padding={3} style={styles.errorBanner}>
            <Text variant="subhead" tone="danger">
              {errorMessage}
            </Text>
          </Surface>
        ) : null}

        {/* Optional receipt attachment */}
        {mode !== 'transfer' ? (
          <Surface level="surface1" radius="md" padding={3} style={styles.receiptCard}>
            {!stagedReceipt ? (
              <View style={styles.receiptEmptyRow}>
                <View style={styles.receiptMetaCol}>
                  <View style={styles.receiptHeaderRow}>
                    <ReceiptText color={colors.accent.primary} size={16} strokeWidth={1.75} />
                    <Text variant="bodyMedium">Receipt</Text>
                  </View>
                </View>

                {scanningReceipt ? (
                  <View style={styles.scanningBadge}>
                    <ActivityIndicator size="small" color={colors.accent.primary} />
                  </View>
                ) : (
                  <View style={styles.receiptActionsRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Take receipt photo"
                      onPress={() => void handleCaptureOrPickReceipt('camera')}
                      style={({ pressed }) => [
                        styles.receiptActionPill,
                        pressed ? styles.receiptActionPillPressed : undefined,
                      ]}
                    >
                      <Camera color={colors.accent.primary} size={14} strokeWidth={2} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Choose receipt photo"
                      onPress={() => void handleCaptureOrPickReceipt('library')}
                      style={({ pressed }) => [
                        styles.receiptActionPill,
                        pressed ? styles.receiptActionPillPressed : undefined,
                      ]}
                    >
                      <ImageIcon color={colors.text.primary} size={14} strokeWidth={2} />
                    </Pressable>
                  </View>
                )}
              </View>
            ) : (
              <View style={styles.stagedWrap}>
                <View style={styles.stagedTopRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Preview attached receipt"
                    onPress={() => setViewerVisible(true)}
                  >
                    <Image
                      source={{ uri: stagedReceipt.localUri }}
                      style={styles.stagedThumb}
                      resizeMode="cover"
                    />
                  </Pressable>

                  <View style={styles.stagedInfoCol}>
                    <Text variant="bodyMedium">Receipt attached</Text>
                    <Text variant="caption" tone="secondary" numberOfLines={1}>
                      {formatReceiptFileSize(stagedReceipt.byteSize)} · Saved on device
                    </Text>
                    <View style={styles.stagedBtnRow}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Replace receipt photo"
                        onPress={() => void handleCaptureOrPickReceipt('library')}
                        style={styles.inlineChipBtn}
                      >
                        <Text variant="caption" tone="secondary">
                          Replace
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Remove staged receipt"
                        onPress={handleRemoveStagedReceipt}
                        style={styles.inlineDangerChipBtn}
                      >
                        <Trash2 color={colors.semantic.danger} size={12} strokeWidth={2} />
                        <Text variant="caption" tone="danger">
                          Remove
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                </View>

                {suggestionHasData && parsedSuggestion ? (
                  <View style={styles.suggestionBox}>
                    <View style={styles.suggestionHeader}>
                      <View style={styles.suggestionTitleRow}>
                        <Sparkles color={colors.accent.primary} size={14} strokeWidth={2} />
                        <Text variant="caption" tone="accent">
                          Detected from receipt
                        </Text>
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Apply suggested fields"
                        onPress={handleApplyAllSuggestions}
                        style={({ pressed }) => [
                          styles.applyAllBtn,
                          pressed ? styles.applyAllBtnPressed : undefined,
                        ]}
                      >
                        <Check color={colors.bg.canvas} size={12} strokeWidth={2.5} />
                        <Text variant="caption" style={styles.applyAllText}>
                          Apply all
                        </Text>
                      </Pressable>
                    </View>

                    <View style={styles.suggestionChipsRow}>
                      {suggestedTotalFormatted && parsedSuggestion.totalInputText ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Use suggested amount ${suggestedTotalFormatted}`}
                          onPress={() => applyFieldSuggestion('amount')}
                          style={[
                            styles.suggestionChip,
                            amountInput === parsedSuggestion.totalInputText
                              ? styles.suggestionChipApplied
                              : undefined,
                          ]}
                        >
                          <Text
                            variant="caption"
                            tone={
                              amountInput === parsedSuggestion.totalInputText ? 'accent' : 'primary'
                            }
                          >
                            Total: {suggestedTotalFormatted}
                          </Text>
                        </Pressable>
                      ) : null}

                      {parsedSuggestion.merchant ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Use suggested merchant ${parsedSuggestion.merchant}`}
                          onPress={() => applyFieldSuggestion('merchant')}
                          style={[
                            styles.suggestionChip,
                            description.trim() === parsedSuggestion.merchant
                              ? styles.suggestionChipApplied
                              : undefined,
                          ]}
                        >
                          <Text
                            variant="caption"
                            tone={
                              description.trim() === parsedSuggestion.merchant
                                ? 'accent'
                                : 'primary'
                            }
                            numberOfLines={1}
                          >
                            {parsedSuggestion.merchant}
                          </Text>
                        </Pressable>
                      ) : null}

                      {parsedSuggestion.date ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Use suggested date ${parsedSuggestion.date}`}
                          onPress={() => applyFieldSuggestion('date')}
                          style={[
                            styles.suggestionChip,
                            localDate.trim() === parsedSuggestion.date
                              ? styles.suggestionChipApplied
                              : undefined,
                          ]}
                        >
                          <Text
                            variant="caption"
                            tone={localDate.trim() === parsedSuggestion.date ? 'accent' : 'primary'}
                          >
                            {parsedSuggestion.date}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                ) : null}
              </View>
            )}

            {receiptBanner ? (
              <Text
                variant="caption"
                tone="secondary"
                style={styles.receiptBannerText}
                numberOfLines={2}
              >
                {receiptBanner}
              </Text>
            ) : null}
          </Surface>
        ) : null}

        {/* Split-tender toggle (Expense & Income when 2+ same-currency active accounts exist) */}
        {canSplitAcrossAccounts ? (
          <Surface level="surface1" radius="md" padding={3} style={styles.splitToggleCard}>
            <View style={styles.splitToggleRow}>
              <View style={styles.splitToggleTextCol}>
                <View style={styles.receiptHeaderRow}>
                  <Layers color={colors.accent.primary} size={16} strokeWidth={1.75} />
                  <Text variant="bodyMedium">Split across accounts</Text>
                </View>
                <Text variant="caption" tone="tertiary">
                  {mode === 'expense'
                    ? 'Pay one expense from 2 or more accounts at once'
                    : 'Receive one income across 2 or more accounts'}
                </Text>
              </View>
              <Switch
                accessibilityLabel="Split across accounts"
                value={activeSplitMode}
                onValueChange={handleToggleSplitMode}
                trackColor={{ false: colors.bg.surface3, true: colors.accent.subtle }}
                thumbColor={activeSplitMode ? colors.accent.primary : colors.text.secondary}
              />
            </View>
          </Surface>
        ) : null}

        {/* Account picker (single account) OR Split-tender payment legs */}
        {activeSplitMode && splitEvaluation ? (
          <Surface level="surface1" radius="md" padding={3} style={styles.splitCard}>
            <View style={styles.splitHeaderRow}>
              <View style={styles.splitStatusCol}>
                <Text variant="bodyMedium">Payment legs ({splitLegs.length})</Text>
                <Text variant="caption" tone="secondary">
                  Allocated{' '}
                  {formatMoney(createMoney(splitEvaluation.allocatedMinor, activeCurrency))} of{' '}
                  {formatMoney(createMoney(splitEvaluation.totalMinor, activeCurrency))}
                </Text>
              </View>

              {splitEvaluation.isValid ? (
                <View style={[styles.splitStatusPill, styles.splitStatusMatched]}>
                  <Check color={colors.accent.primary} size={12} strokeWidth={2.5} />
                  <Text variant="caption" tone="accent">
                    Matched
                  </Text>
                </View>
              ) : splitEvaluation.hasDuplicateAccount ? (
                <View style={[styles.splitStatusPill, styles.splitStatusDanger]}>
                  <Text variant="caption" tone="danger">
                    Duplicate account
                  </Text>
                </View>
              ) : splitEvaluation.overAllocatedMinor > 0n ? (
                <View style={[styles.splitStatusPill, styles.splitStatusDanger]}>
                  <Text variant="caption" tone="danger">
                    Over{' '}
                    {formatMoney(createMoney(splitEvaluation.overAllocatedMinor, activeCurrency))}
                  </Text>
                </View>
              ) : splitEvaluation.totalMinor > 0n ? (
                <View style={styles.splitStatusPill}>
                  <Text variant="caption" tone="secondary">
                    Left {formatMoney(createMoney(splitEvaluation.remainingMinor, activeCurrency))}
                  </Text>
                </View>
              ) : (
                <View style={styles.splitStatusPill}>
                  <Text variant="caption" tone="tertiary">
                    Enter total
                  </Text>
                </View>
              )}
            </View>

            {parsedTotalMinor !== null && parsedTotalMinor > 0n ? (
              <View style={styles.splitToolsRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Split evenly across legs"
                  onPress={handleSplitEvenly}
                  style={({ pressed }) => [
                    styles.inlineChipBtn,
                    pressed ? styles.receiptActionPillPressed : undefined,
                  ]}
                >
                  <Text variant="caption" tone="accent">
                    Split evenly
                  </Text>
                </Pressable>
              </View>
            ) : null}

            <View style={styles.splitLegsList}>
              {splitLegs.map((leg, idx) => {
                const selectedAcc = eligibleSplitAccounts.find((a) => a.id === leg.accountId);
                const otherSelectedIds = new Set(
                  splitLegs
                    .filter((other) => other.key !== leg.key)
                    .map((other) => other.accountId),
                );
                const restForThisLeg = computeFillRemainingForLeg(
                  parsedTotalMinor,
                  parsedSplitLegInputs,
                  idx,
                );
                const currentLegMinor = parsedSplitLegInputs[idx]?.amountMinor ?? null;
                const showFillRest = restForThisLeg > 0n && currentLegMinor !== restForThisLeg;

                return (
                  <View key={leg.key} style={styles.splitLegBox}>
                    <View style={styles.splitLegTopRow}>
                      <View style={styles.splitLegTitleRow}>
                        <Text variant="caption" tone="secondary">
                          Account {idx + 1}
                        </Text>
                        {selectedAcc ? (
                          <Text variant="caption" tone="tertiary">
                            {formatAccountKindLabel(selectedAcc.kind)}
                          </Text>
                        ) : null}
                      </View>
                      <View style={styles.splitLegActionsRow}>
                        {showFillRest ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Fill remaining into account ${idx + 1}`}
                            onPress={() => handleFillRemainingForLeg(idx)}
                            style={styles.inlineChipBtn}
                          >
                            <Text variant="caption" tone="accent">
                              Fill rest
                            </Text>
                          </Pressable>
                        ) : null}
                        {splitLegs.length > 2 ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Remove account ${idx + 1}`}
                            onPress={() => handleRemoveSplitLeg(leg.key)}
                            style={styles.inlineDangerChipBtn}
                          >
                            <Trash2 color={colors.semantic.danger} size={12} strokeWidth={2} />
                          </Pressable>
                        ) : null}
                      </View>
                    </View>

                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.chipRow}
                    >
                      {eligibleSplitAccounts.map((acc) => {
                        const selected = acc.id === leg.accountId;
                        const usedElsewhere = otherSelectedIds.has(acc.id);
                        return (
                          <Pressable
                            key={acc.id}
                            accessibilityRole="button"
                            accessibilityLabel={`Leg ${idx + 1} account ${acc.name}`}
                            onPress={() => handleUpdateLegAccount(leg.key, acc.id)}
                            style={[
                              styles.legChip,
                              selected ? styles.chipActive : undefined,
                              usedElsewhere && !selected ? styles.legChipUsedElsewhere : undefined,
                            ]}
                          >
                            <Text
                              variant="caption"
                              tone={selected ? 'accent' : usedElsewhere ? 'tertiary' : 'secondary'}
                            >
                              {acc.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>

                    <View style={styles.legAmountInputWrap}>
                      <Text variant="subhead" tone="secondary">
                        {fromCurrencyDef.symbol}
                      </Text>
                      <TextInput
                        accessibilityLabel={`Payment leg ${idx + 1} amount`}
                        value={leg.amountText}
                        onChangeText={(val) => handleUpdateLegAmount(leg.key, val)}
                        keyboardType="decimal-pad"
                        placeholder="0"
                        placeholderTextColor={colors.text.tertiary}
                        style={styles.legAmountInput}
                      />
                    </View>
                  </View>
                );
              })}
            </View>

            {splitLegs.length < eligibleSplitAccounts.length ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Add another account"
                onPress={handleAddSplitLeg}
                style={({ pressed }) => [
                  styles.addLegBtn,
                  pressed ? styles.receiptActionPillPressed : undefined,
                ]}
              >
                <Plus color={colors.accent.primary} size={15} strokeWidth={2} />
                <Text variant="caption" tone="accent">
                  Add another account
                </Text>
              </Pressable>
            ) : null}
          </Surface>
        ) : (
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
        )}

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
              Exchange rate (1 {activeCurrency} in {reportingCurrency})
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
            onPress={() => {
              setLocalDate(todayIso);
              setDateEditedByUser(true);
            }}
            style={[styles.chip, localDate === todayIso ? styles.chipActive : undefined]}
          >
            <Text variant="caption" tone={localDate === todayIso ? 'accent' : 'secondary'}>
              Today
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setLocalDate(yesterdayIso);
              setDateEditedByUser(true);
            }}
            style={[styles.chip, localDate === yesterdayIso ? styles.chipActive : undefined]}
          >
            <Text variant="caption" tone={localDate === yesterdayIso ? 'accent' : 'secondary'}>
              Yesterday
            </Text>
          </Pressable>
          <TextInput
            value={localDate}
            onChangeText={(val) => {
              setLocalDate(val);
              setDateEditedByUser(true);
            }}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={colors.text.tertiary}
            style={styles.dateInput}
          />
        </View>

        <TextInput
          value={description}
          onChangeText={(val) => {
            setDescription(val);
            setDescriptionEditedByUser(val.trim().length > 0);
          }}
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
      </KeyboardAwareScrollView>

      {/* Lower thumb zone: custom numeric keypad (single-account) + primary save CTA */}
      <View style={styles.keypadArea}>
        {!activeSplitMode && !softKeyboardOpen ? (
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
        ) : splitEvaluation ? (
          <View style={styles.splitFooterRow}>
            <Text variant="caption" tone="secondary">
              {splitEvaluation.isValid
                ? `${splitLegs.length} accounts matched`
                : splitEvaluation.hasDuplicateAccount
                  ? 'Each leg must use a distinct account'
                  : splitEvaluation.overAllocatedMinor > 0n
                    ? `Over by ${formatMoney(createMoney(splitEvaluation.overAllocatedMinor, activeCurrency))}`
                    : splitEvaluation.totalMinor > 0n
                      ? `Remaining ${formatMoney(createMoney(splitEvaluation.remainingMinor, activeCurrency))}`
                      : 'Enter total and account split amounts'}
            </Text>
            <Text variant="caption" tone={splitEvaluation.isValid ? 'accent' : 'tertiary'}>
              {formatMoney(createMoney(splitEvaluation.allocatedMinor, activeCurrency))}
            </Text>
          </View>
        ) : null}

        <Button
          label={saving ? 'Saving…' : ctaLabel}
          variant="primary"
          onPress={() => void handleSave()}
          disabled={
            saving ||
            (mode === 'transfer' && accounts.length < 2) ||
            (activeSplitMode && !(splitEvaluation?.isValid ?? false))
          }
          fullWidth
        />
      </View>

      <ReceiptViewerModal
        visible={viewerVisible}
        uri={stagedReceipt?.localUri ?? null}
        title="Attached receipt"
        subtitle={stagedReceipt ? formatReceiptFileSize(stagedReceipt.byteSize) : null}
        onClose={() => setViewerVisible(false)}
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
      paddingVertical: spacing[2],
      gap: spacing[1],
    },
    amountText: {
      textAlign: 'center',
    },
    splitTotalInputRow: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'center',
      gap: spacing[2],
      paddingHorizontal: spacing[4],
      paddingVertical: spacing[1],
      borderRadius: radii.md,
      backgroundColor: colors.bg.surface1,
      minWidth: 180,
    },
    splitTotalInput: {
      ...typography.balanceHero,
      color: colors.text.primary,
      minWidth: 96,
      textAlign: 'center',
      paddingVertical: 2,
    },
    splitToggleCard: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    splitToggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    splitToggleTextCol: {
      flex: 1,
      gap: 2,
    },
    splitCard: {
      gap: spacing[3],
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    splitHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
    },
    splitStatusCol: {
      flex: 1,
      gap: 2,
    },
    splitStatusPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing[3],
      paddingVertical: 5,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface2,
    },
    splitStatusMatched: {
      backgroundColor: colors.accent.subtle,
    },
    splitStatusDanger: {
      backgroundColor: colors.semantic.dangerSubtle,
    },
    splitToolsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    splitLegsList: {
      gap: spacing[2],
    },
    splitLegBox: {
      backgroundColor: colors.bg.surface2,
      borderRadius: radii.sm,
      padding: spacing[3],
      gap: spacing[2],
    },
    splitLegTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
    },
    splitLegTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    splitLegActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    legChip: {
      minHeight: 32,
      paddingHorizontal: spacing[3],
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface3,
      justifyContent: 'center',
    },
    legChipUsedElsewhere: {
      opacity: 0.55,
    },
    legAmountInputWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      backgroundColor: colors.bg.surface1,
      borderRadius: radii.sm,
      paddingHorizontal: spacing[3],
      minHeight: 42,
    },
    legAmountInput: {
      flex: 1,
      ...typography.bodyMedium,
      color: colors.text.primary,
      paddingVertical: 6,
    },
    addLegBtn: {
      minHeight: 38,
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
    },
    splitFooterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
    },
    errorBanner: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.semantic.danger,
    },
    receiptCard: {
      gap: spacing[2],
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    receiptEmptyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
      flexWrap: 'wrap',
    },
    receiptMetaCol: {
      flex: 1,
      minWidth: 140,
      gap: 2,
    },
    receiptHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    receiptActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    receiptActionPill: {
      width: 40,
      minHeight: 34,
      height: 40,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    receiptActionPillPressed: {
      backgroundColor: colors.bg.surface3,
    },
    scanningBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1],
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
    stagedWrap: {
      gap: spacing[3],
    },
    stagedTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
    },
    stagedThumb: {
      width: 56,
      height: 72,
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
    },
    stagedInfoCol: {
      flex: 1,
      gap: spacing[1],
    },
    stagedBtnRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      marginTop: 2,
    },
    inlineChipBtn: {
      paddingHorizontal: spacing[2],
      paddingVertical: 4,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface2,
    },
    inlineDangerChipBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing[2],
      paddingVertical: 4,
      borderRadius: radii.pill,
      backgroundColor: colors.semantic.dangerSubtle,
    },
    suggestionBox: {
      backgroundColor: colors.bg.surface2,
      borderRadius: radii.sm,
      padding: spacing[3],
      gap: spacing[2],
    },
    suggestionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
    },
    suggestionTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[1],
    },
    applyAllBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing[3],
      paddingVertical: 5,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.action,
    },
    applyAllBtnPressed: {
      opacity: 0.85,
    },
    applyAllText: {
      color: colors.bg.canvas,
      fontWeight: '600',
    },
    suggestionChipsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing[2],
    },
    suggestionChip: {
      maxWidth: '100%',
      paddingHorizontal: spacing[3],
      paddingVertical: 6,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface3,
    },
    suggestionChipApplied: {
      backgroundColor: colors.accent.subtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.accent.primary,
    },
    receiptBannerText: {
      paddingTop: 2,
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
}
