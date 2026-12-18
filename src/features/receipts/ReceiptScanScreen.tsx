import { useThemedStyles } from '@/ui/theme';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pencil,
  ScanLine,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { parseFxRateString } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import { formatUtcDateToIso } from '@/data/localRuntime';
import { suggestReceiptCategory, suggestReceiptDecimal } from '@/domain/receipts';
import { useFinance } from '@/features/finance/FinanceProvider';
import { ReceiptViewerModal } from '@/features/receipts/ReceiptViewerModal';
import {
  formatReceiptFileSize,
  hasAnyReceiptSuggestion,
  type StagedReceipt,
} from '@/features/receipts/receiptWorkflow';
import {
  Button,
  Divider,
  KeyboardAwareScrollView,
  MoneyText,
  Surface,
  Text,
} from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

/**
 * Direct "Scan Receipt -> Draft Transaction -> Approve & Save" workflow (M6 Stage 6).
 *
 * Guarantees:
 *  - 100% offline, $0 on-device OCR (Google ML Kit on Android, Apple Vision on iOS).
 *  - All monetary values parsed into exact M2 bigint minor units (zero JS floats).
 *  - Never commits to encrypted SQLCipher SQLite until user explicitly taps "Approve & Save".
 *  - Cleans up staged app-private receipt image immediately if user discards or closes.
 */
export function ReceiptScanScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const {
    snapshot,
    captureAndScanReceipt,
    discardStagedReceipt,
    createCategorizedTransaction,
    attachReceiptToTransaction,
  } = useFinance();

  const [todayIso] = useState(() => formatUtcDateToIso(Date.now()));
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [staged, setStaged] = useState<StagedReceipt | null>(null);
  const [editingDraft, setEditingDraft] = useState(false);
  const [showOcrText, setShowOcrText] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);

  // Draft transaction fields (never committed to SQLite until "Approve & Save")
  const [draftAmountInput, setDraftAmountInput] = useState('');
  const [keptWholeAmount, setKeptWholeAmount] = useState(false);
  const [draftMerchant, setDraftMerchant] = useState('');
  const [draftDate, setDraftDate] = useState(todayIso);
  const [draftAccountId, setDraftAccountId] = useState<Uuid | null>(null);
  const [draftCategoryId, setDraftCategoryId] = useState<Uuid | null>(null);
  const [draftFxRate, setDraftFxRate] = useState('');
  const [draftNotes, setDraftNotes] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const stagedUriRef = useRef<string | null>(null);

  const accounts = useMemo(() => snapshot?.accounts.map((a) => a.account) ?? [], [snapshot]);
  const expenseCategories = useMemo(
    () => snapshot?.categories.filter((c) => c.kind === 'expense') ?? [],
    [snapshot],
  );

  if (!snapshot) {
    return null;
  }

  const primaryAccount = accounts[0] ?? null;
  const selectedAccount = accounts.find((a) => a.id === draftAccountId) ?? primaryAccount;
  const selectedCategory =
    expenseCategories.find((c) => c.id === draftCategoryId) ?? expenseCategories[0] ?? null;

  const reportingCurrency = snapshot.ledger.reportingCurrency;
  const needsManualFx = selectedAccount !== null && selectedAccount.currency !== reportingCurrency;

  const cleanupStagedUri = async () => {
    const uri = stagedUriRef.current;
    stagedUriRef.current = null;
    if (uri) {
      await discardStagedReceipt(uri);
    }
  };

  const handleClose = () => {
    void cleanupStagedUri();
    router.back();
  };

  const handleDiscard = async () => {
    await cleanupStagedUri();
    setStaged(null);
    setEditingDraft(false);
    setShowOcrText(false);
    setDraftAmountInput('');
    setDraftMerchant('');
    setDraftDate(todayIso);
    setDraftNotes('');
    setErrorMessage(null);
    setStatusNotice(null);
    router.back();
  };

  const handleScan = async (mode: 'camera' | 'library') => {
    if (scanning || !primaryAccount) return;
    setScanning(true);
    setErrorMessage(null);
    setStatusNotice(null);

    try {
      const result = await captureAndScanReceipt(mode, primaryAccount.currency);
      if (result.status === 'cancelled') {
        return;
      }
      if (result.status === 'permission_denied' || result.status === 'error') {
        setErrorMessage(result.message);
        return;
      }

      // Discard any prior unapproved staged receipt before storing the new one
      const previousUri = stagedUriRef.current;
      if (previousUri && previousUri !== result.staged.localUri) {
        void discardStagedReceipt(previousUri);
      }
      stagedUriRef.current = result.staged.localUri;
      setStaged(result.staged);

      const parsed = result.staged.parsed;
      const suggestedCat = suggestReceiptCategory(
        parsed?.merchant ?? null,
        result.staged.ocrText ?? '',
        expenseCategories.map((c) => ({ id: c.id, name: c.name, slug: c.slug })),
      );

      setDraftAccountId(primaryAccount.id);
      setDraftCategoryId(
        (suggestedCat.categoryId as Uuid | null) ?? expenseCategories[0]?.id ?? null,
      );
      const trustedTotal = parsed?.confidence.total === 'high' ? parsed.totalInputText : null;
      setDraftAmountInput(trustedTotal ?? '');
      setKeptWholeAmount(false);
      setDraftMerchant(parsed?.merchant ?? '');
      setDraftDate(parsed?.date ?? todayIso);
      setDraftNotes(parsed?.invoiceNo ? `Invoice ${parsed.invoiceNo}` : '');

      // Unverified item prices must never be treated as the receipt total.
      const missingTotal = !trustedTotal;
      setEditingDraft(missingTotal);

      if (result.staged.ocrNotice) {
        setStatusNotice(result.staged.ocrNotice);
      } else if (missingTotal) {
        setStatusNotice(
          'No reliable total was found. Check the receipt and enter the grand total before approving.',
        );
      } else {
        setStatusNotice(null);
      }

      void Haptics.selectionAsync();
    } finally {
      setScanning(false);
    }
  };

  const handleApproveAndSave = async () => {
    if (saving || !staged || !selectedAccount || !selectedCategory) return;
    setErrorMessage(null);

    if (!isValidIsoLocalDate(draftDate.trim())) {
      setErrorMessage('Enter a valid date in YYYY-MM-DD format.');
      setEditingDraft(true);
      return;
    }

    let parsedAmount;
    try {
      parsedAmount = parseMoneyInput(draftAmountInput, selectedAccount.currency);
    } catch {
      setErrorMessage('Enter a valid positive amount before approving.');
      setEditingDraft(true);
      return;
    }
    if (parsedAmount.amountMinor <= 0n) {
      setErrorMessage('Amount must be greater than zero.');
      setEditingDraft(true);
      return;
    }

    if (needsManualFx) {
      try {
        parseFxRateString(draftFxRate);
      } catch {
        setErrorMessage(
          `Enter a valid FX rate (1 ${selectedAccount.currency} in ${reportingCurrency}).`,
        );
        setEditingDraft(true);
        return;
      }
    }

    setSaving(true);
    try {
      const created = createCategorizedTransaction({
        type: 'expense',
        accountId: selectedAccount.id,
        categoryId: selectedCategory.id,
        amountMinorPositive: parsedAmount.amountMinor,
        localDate: draftDate.trim(),
        description: draftMerchant.trim() || 'Receipt expense',
        notes: draftNotes.trim() || null,
        source: 'receipt',
        fxRateToReporting: needsManualFx ? draftFxRate.trim() : undefined,
      });

      await attachReceiptToTransaction(created.aggregate.id, staged);
      stagedUriRef.current = null;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      router.replace(`/transaction/${created.aggregate.id}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to save receipt transaction.');
    } finally {
      setSaving(false);
    }
  };

  // Safe bigint preview of draft amount
  let draftMoneyPreview: ReturnType<typeof formatMoneyParts> | null = null;
  if (selectedAccount && draftAmountInput.trim().length > 0) {
    try {
      const parsed = parseMoneyInput(draftAmountInput, selectedAccount.currency);
      if (parsed.amountMinor > 0n) {
        draftMoneyPreview = formatMoneyParts(
          createMoney(-parsed.amountMinor, selectedAccount.currency),
        );
      }
    } catch {
      draftMoneyPreview = null;
    }
  }

  const decimalSuggestion =
    !keptWholeAmount && staged?.parsed?.totalInputText === draftAmountInput
      ? suggestReceiptDecimal(draftAmountInput, staged.parsed.currency)
      : null;

  const ocrConfidenceLabel = (() => {
    if (!staged) return null;
    if (staged.ocrStatus === 'failed' || staged.ocrStatus === 'skipped') {
      return { text: 'Manual review needed', tone: 'warning' as const };
    }
    const p = staged.parsed;
    if (!p || !hasAnyReceiptSuggestion(p)) {
      return { text: 'Blurry / low confidence', tone: 'warning' as const };
    }
    if (p.confidence.total === 'high' && p.confidence.merchant === 'high') {
      return { text: 'High OCR confidence', tone: 'accent' as const };
    }
    if (p.totalMinor !== null) {
      return { text: 'Medium confidence · Verify fields', tone: 'secondary' as const };
    }
    return { text: 'Amount missing · Verify fields', tone: 'warning' as const };
  })();

  if (accounts.length === 0) {
    return (
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.topBar}>
          <Text variant="sectionTitle">Scan receipt</Text>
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
              Create at least one bank, wallet, or cash account before scanning receipts.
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

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      {/* Top header */}
      <View style={styles.topBar}>
        <View style={styles.headerTitleRow}>
          <ScanLine color={colors.accent.primary} size={18} strokeWidth={2} />
          <Text variant="sectionTitle">{staged ? 'Review & Approve Receipt' : 'Scan receipt'}</Text>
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
        {errorMessage ? (
          <Surface level="surface2" radius="sm" padding={3} style={styles.errorBanner}>
            <Text variant="subhead" tone="danger">
              {errorMessage}
            </Text>
          </Surface>
        ) : null}

        {!staged ? (
          /* Step 1: Capture / Pick Receipt */
          <Surface level="surface1" radius="md" padding={5} style={styles.captureCard}>
            <View style={styles.captureIconCircle}>
              <ScanLine color={colors.accent.primary} size={28} strokeWidth={1.75} />
            </View>
            <Text variant="screenTitle" style={styles.centerText}>
              Add a receipt
            </Text>
            <Text variant="subhead" tone="secondary" style={styles.centerText}>
              Take a photo or choose one from your gallery.
            </Text>

            {scanning ? (
              <View style={styles.scanningBox}>
                <ActivityIndicator size="small" color={colors.accent.primary} />
                <Text variant="bodyMedium" tone="accent">
                  Reading receipt…
                </Text>
              </View>
            ) : (
              <View style={styles.captureButtons}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Take receipt photo"
                  onPress={() => void handleScan('camera')}
                  style={({ pressed }) => [
                    styles.primaryActionBtn,
                    pressed ? styles.primaryActionBtnPressed : undefined,
                  ]}
                >
                  <Camera color={colors.bg.canvas} size={18} strokeWidth={2} />
                  <Text variant="bodyMedium" style={styles.primaryActionLabel}>
                    Take receipt photo
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Pick receipt from gallery"
                  onPress={() => void handleScan('library')}
                  style={({ pressed }) => [
                    styles.secondaryActionBtn,
                    pressed ? styles.secondaryActionBtnPressed : undefined,
                  ]}
                >
                  <ImageIcon color={colors.text.primary} size={18} strokeWidth={1.75} />
                  <Text variant="bodyMedium">Pick from gallery</Text>
                </Pressable>
              </View>
            )}

            <Text variant="caption" tone="tertiary" style={styles.centerText}>
              Review before saving.
            </Text>
          </Surface>
        ) : (
          /* Step 2: Review & Approve Receipt Draft */
          <>
            {/* Receipt thumbnail + OCR status header */}
            <Surface level="surface1" radius="md" padding={4} style={styles.previewCard}>
              <View style={styles.previewRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Inspect scanned receipt"
                  onPress={() => setViewerOpen(true)}
                >
                  <Image
                    source={{ uri: staged.localUri }}
                    style={styles.thumbImage}
                    resizeMode="cover"
                  />
                </Pressable>

                <View style={styles.previewInfo}>
                  <View style={styles.confidenceRow}>
                    {ocrConfidenceLabel?.tone === 'warning' ? (
                      <AlertTriangle color={colors.semantic.warning} size={14} strokeWidth={2} />
                    ) : (
                      <Sparkles color={colors.accent.primary} size={14} strokeWidth={2} />
                    )}
                    <Text variant="caption" tone={ocrConfidenceLabel?.tone ?? 'secondary'}>
                      {ocrConfidenceLabel?.text ?? 'Scanned on device'}
                    </Text>
                  </View>

                  <Text variant="bodyMedium">Draft not saved yet</Text>
                  <Text variant="caption" tone="secondary">
                    {formatReceiptFileSize(staged.byteSize)} · Tap image to zoom
                  </Text>

                  <View style={styles.rescanRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Rescan from camera"
                      onPress={() => void handleScan('camera')}
                      style={styles.miniPill}
                    >
                      <Text variant="caption" tone="secondary">
                        Retake
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Pick different receipt"
                      onPress={() => void handleScan('library')}
                      style={styles.miniPill}
                    >
                      <Text variant="caption" tone="secondary">
                        Change photo
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </View>

              {statusNotice ? (
                <View style={styles.warningBox}>
                  <AlertTriangle color={colors.semantic.warning} size={15} strokeWidth={2} />
                  <Text variant="caption" tone="warning" style={styles.warningText}>
                    {statusNotice}
                  </Text>
                </View>
              ) : null}
            </Surface>

            {/* Pre-built Draft Transaction Summary Card */}
            <Surface level="surface1" radius="md" style={styles.draftCard}>
              <View style={styles.draftHero}>
                <Text variant="caption" tone="tertiary">
                  DRAFT EXPENSE · {selectedAccount?.currency ?? reportingCurrency}
                </Text>
                {draftMoneyPreview ? (
                  <MoneyText
                    variant="balanceHero"
                    kind="expense"
                    currencyLabel={draftMoneyPreview.currencyLabel}
                    majorFormatted={draftMoneyPreview.majorFormatted}
                    minorFormatted={draftMoneyPreview.minorFormatted}
                    privacyHidden={false}
                  />
                ) : (
                  <Text variant="balanceSection" tone="warning">
                    Enter amount
                  </Text>
                )}
              </View>

              {decimalSuggestion && (
                <View style={styles.warningBox}>
                  <AlertTriangle color={colors.semantic.warning} size={16} />
                  <View style={styles.fieldGroup}>
                    <Text tone="warning" variant="caption">
                      Check the decimal point. Did the receipt mean {decimalSuggestion}?
                    </Text>
                    <View style={styles.rescanRow}>
                      <Pressable
                        style={styles.miniPill}
                        onPress={() => setDraftAmountInput(decimalSuggestion)}
                      >
                        <Text variant="caption">Use {decimalSuggestion}</Text>
                      </Pressable>
                      <Pressable style={styles.miniPill} onPress={() => setKeptWholeAmount(true)}>
                        <Text variant="caption">Keep {draftAmountInput}</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              )}

              <Divider insetLeft={spacing[4]} />

              <View style={styles.draftRow}>
                <Text variant="subhead" tone="secondary">
                  Merchant
                </Text>
                <Text variant="body" style={styles.draftValue} numberOfLines={1}>
                  {draftMerchant.trim() || 'Receipt expense'}
                </Text>
              </View>
              <Divider insetLeft={spacing[4]} />

              <View style={styles.draftRow}>
                <Text variant="subhead" tone="secondary">
                  Account
                </Text>
                <Text variant="body" style={styles.draftValue}>
                  {selectedAccount ? `${selectedAccount.name} (${selectedAccount.currency})` : '—'}
                </Text>
              </View>
              <Divider insetLeft={spacing[4]} />

              <View style={styles.draftRow}>
                <Text variant="subhead" tone="secondary">
                  Category
                </Text>
                <Text variant="body" style={styles.draftValue}>
                  {selectedCategory?.name ?? '—'}
                </Text>
              </View>
              <Divider insetLeft={spacing[4]} />

              <View style={styles.draftRow}>
                <Text variant="subhead" tone="secondary">
                  Date
                </Text>
                <Text variant="body" style={styles.draftValue}>
                  {draftDate}
                </Text>
              </View>
            </Surface>

            {/* Expandable Inline Draft Editor */}
            {editingDraft ? (
              <Surface level="surface1" radius="md" padding={4} style={styles.editorCard}>
                <Text variant="sectionTitle">Edit draft details</Text>

                {!draftAmountInput && staged.parsed?.confidence.total === 'medium' && staged.parsed.totalInputText && (
                  <View style={styles.warningBox}>
                    <AlertTriangle color={colors.semantic.warning} size={15} />
                    <View style={styles.fieldGroup}>
                      <Text tone="warning" variant="caption">The detected total is uncertain. Check it against the receipt.</Text>
                      <View style={styles.rescanRow}>
                        <Pressable style={styles.miniPill} onPress={() => setDraftAmountInput(staged.parsed!.totalInputText!)} >
                          <Text variant="caption">Use {staged.parsed.totalInputText}</Text>
                        </Pressable>
                        {suggestReceiptDecimal(staged.parsed.totalInputText, staged.parsed.currency) && (
                          <Pressable style={styles.miniPill} onPress={() => setDraftAmountInput(suggestReceiptDecimal(staged.parsed!.totalInputText, staged.parsed!.currency)!)} >
                            <Text variant="caption">Use {suggestReceiptDecimal(staged.parsed.totalInputText, staged.parsed.currency)}</Text>
                          </Pressable>
                        )}
                      </View>
                    </View>
                  </View>
                )}

                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Amount ({selectedAccount?.currency ?? reportingCurrency})
                  </Text>
                  <TextInput
                    accessibilityLabel="Draft amount"
                    value={draftAmountInput}
                    onChangeText={setDraftAmountInput}
                    keyboardType="decimal-pad"
                    placeholder="0"
                    placeholderTextColor={colors.text.tertiary}
                    style={styles.textInput}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Merchant / Description
                  </Text>
                  <TextInput
                    accessibilityLabel="Draft merchant"
                    value={draftMerchant}
                    onChangeText={setDraftMerchant}
                    placeholder="Merchant or store name"
                    placeholderTextColor={colors.text.tertiary}
                    style={styles.textInput}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Date (YYYY-MM-DD)
                  </Text>
                  <TextInput
                    accessibilityLabel="Draft date"
                    value={draftDate}
                    onChangeText={setDraftDate}
                    placeholder="2026-12-12"
                    placeholderTextColor={colors.text.tertiary}
                    autoCapitalize="none"
                    style={styles.textInput}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Account
                  </Text>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.chipRow}
                  >
                    {accounts.map((acc) => {
                      const active = acc.id === selectedAccount?.id;
                      return (
                        <Pressable
                          key={acc.id}
                          accessibilityRole="button"
                          onPress={() => setDraftAccountId(acc.id)}
                          style={[styles.chip, active ? styles.chipActive : undefined]}
                        >
                          <Text variant="caption" tone={active ? 'accent' : 'secondary'}>
                            {acc.name} ({acc.currency})
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                </View>

                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Category
                  </Text>
                  <View style={styles.chipWrap}>
                    {expenseCategories.map((cat) => {
                      const active = cat.id === selectedCategory?.id;
                      return (
                        <Pressable
                          key={cat.id}
                          accessibilityRole="button"
                          onPress={() => setDraftCategoryId(cat.id)}
                          style={[styles.chip, active ? styles.chipActive : undefined]}
                        >
                          <Text variant="caption" tone={active ? 'accent' : 'secondary'}>
                            {cat.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {needsManualFx && selectedAccount ? (
                  <View style={styles.fieldGroup}>
                    <Text variant="caption" tone="secondary">
                      Exchange rate (1 {selectedAccount.currency} in {reportingCurrency})
                    </Text>
                    <TextInput
                      accessibilityLabel="Draft FX rate"
                      value={draftFxRate}
                      onChangeText={setDraftFxRate}
                      keyboardType="decimal-pad"
                      placeholder="e.g. 279.5"
                      placeholderTextColor={colors.text.tertiary}
                      style={styles.textInput}
                    />
                  </View>
                ) : null}

                <View style={styles.fieldGroup}>
                  <Text variant="caption" tone="secondary">
                    Notes (optional)
                  </Text>
                  <TextInput
                    accessibilityLabel="Draft notes"
                    value={draftNotes}
                    onChangeText={setDraftNotes}
                    placeholder="Optional note or invoice reference"
                    placeholderTextColor={colors.text.tertiary}
                    style={styles.textInput}
                  />
                </View>
              </Surface>
            ) : null}

            {/* Raw OCR Text Inspection */}
            {staged.ocrText ? (
              <Surface level="surface1" radius="md" padding={4} style={styles.ocrSurface}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showOcrText ? 'Hide raw OCR text' : 'Show raw OCR text'}
                  onPress={() => setShowOcrText((prev) => !prev)}
                  style={styles.ocrToggleRow}
                >
                  <Text variant="caption" tone="secondary">
                    Raw on-device OCR text
                  </Text>
                  {showOcrText ? (
                    <ChevronUp color={colors.text.secondary} size={16} />
                  ) : (
                    <ChevronDown color={colors.text.secondary} size={16} />
                  )}
                </Pressable>
                {showOcrText ? (
                  <Text variant="caption" tone="tertiary" style={styles.ocrRawText}>
                    {staged.ocrText}
                  </Text>
                ) : null}
              </Surface>
            ) : null}

            {/* Approval Actions: Approve & Save / Edit / Discard */}
            <View style={styles.footerActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Approve & Save"
                disabled={saving}
                onPress={() => void handleApproveAndSave()}
                style={({ pressed }) => [
                  styles.approveBtn,
                  saving ? styles.approveBtnDisabled : undefined,
                  pressed ? styles.primaryActionBtnPressed : undefined,
                ]}
              >
                <Check color={colors.bg.canvas} size={19} strokeWidth={2.4} />
                <Text variant="bodyMedium" style={styles.primaryActionLabel}>
                  {saving ? 'Saving…' : 'Approve & Save'}
                </Text>
              </Pressable>

              <View style={styles.secondaryActionsRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={editingDraft ? 'Done editing' : 'Edit draft'}
                  onPress={() => setEditingDraft((prev) => !prev)}
                  style={({ pressed }) => [
                    styles.editHalfBtn,
                    pressed ? styles.secondaryActionBtnPressed : undefined,
                  ]}
                >
                  <Pencil color={colors.text.primary} size={16} strokeWidth={1.75} />
                  <Text variant="bodyMedium">{editingDraft ? 'Done editing' : 'Edit'}</Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Discard draft"
                  disabled={saving}
                  onPress={() => void handleDiscard()}
                  style={({ pressed }) => [
                    styles.discardHalfBtn,
                    pressed ? styles.discardHalfBtnPressed : undefined,
                  ]}
                >
                  <Trash2 color={colors.semantic.danger} size={16} strokeWidth={1.75} />
                  <Text variant="bodyMedium" tone="danger">
                    Discard
                  </Text>
                </Pressable>
              </View>
            </View>
          </>
        )}
      </KeyboardAwareScrollView>

      <ReceiptViewerModal
        visible={viewerOpen}
        uri={staged?.localUri ?? null}
        title={draftMerchant.trim() || 'Scanned receipt'}
        subtitle={staged ? formatReceiptFileSize(staged.byteSize) : null}
        onClose={() => setViewerOpen(false)}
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
    headerTitleRow: {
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
      paddingTop: spacing[2],
      paddingBottom: spacing[8],
      gap: spacing[4],
    },
    errorBanner: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.semantic.danger,
    },
    captureCard: {
      alignItems: 'center',
      gap: spacing[4],
      marginTop: spacing[4],
    },
    captureIconCircle: {
      width: 64,
      height: 64,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
      alignItems: 'center',
      justifyContent: 'center',
    },
    centerText: {
      textAlign: 'center',
    },
    scanningBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      paddingHorizontal: spacing[4],
      paddingVertical: spacing[3],
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
    captureButtons: {
      width: '100%',
      gap: spacing[3],
    },
    primaryActionBtn: {
      minHeight: 52,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.action,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
    },
    primaryActionBtnPressed: {
      opacity: 0.85,
    },
    primaryActionLabel: {
      color: colors.text.onAccent,
      fontWeight: '600',
    },
    secondaryActionBtn: {
      minHeight: 50,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface2,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
    },
    secondaryActionBtnPressed: {
      backgroundColor: colors.bg.surface3,
    },
    previewCard: {
      gap: spacing[3],
    },
    previewRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
    },
    thumbImage: {
      width: 72,
      height: 96,
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    previewInfo: {
      flex: 1,
      gap: spacing[1],
    },
    confidenceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[1],
    },
    rescanRow: {
      flexDirection: 'row',
      gap: spacing[2],
      marginTop: spacing[1],
    },
    miniPill: {
      paddingHorizontal: spacing[3],
      paddingVertical: 5,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface2,
    },
    warningBox: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing[2],
      padding: spacing[3],
      borderRadius: radii.sm,
      backgroundColor: colors.semantic.warningSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.semantic.warning,
    },
    warningText: {
      flex: 1,
    },
    draftCard: {
      overflow: 'hidden',
    },
    draftHero: {
      alignItems: 'center',
      paddingVertical: spacing[4],
      paddingHorizontal: spacing[4],
      gap: spacing[1],
    },
    draftRow: {
      paddingHorizontal: spacing[4],
      paddingVertical: spacing[3],
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: spacing[4],
    },
    draftValue: {
      flex: 1,
      textAlign: 'right',
    },
    editorCard: {
      gap: spacing[3],
    },
    fieldGroup: {
      gap: spacing[2],
    },
    textInput: {
      minHeight: layout.minTouchTarget,
      backgroundColor: colors.bg.surface2,
      borderRadius: radii.sm,
      paddingHorizontal: spacing[3],
      ...typography.body,
      color: colors.text.primary,
    },
    chipRow: {
      gap: spacing[2],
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
      backgroundColor: colors.bg.surface2,
      justifyContent: 'center',
    },
    chipActive: {
      backgroundColor: colors.accent.subtle,
    },
    ocrSurface: {
      gap: spacing[2],
    },
    ocrToggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    ocrRawText: {
      paddingTop: spacing[1],
    },
    footerActions: {
      gap: spacing[3],
    },
    approveBtn: {
      minHeight: 54,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.action,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
    },
    approveBtnDisabled: {
      opacity: 0.6,
    },
    secondaryActionsRow: {
      flexDirection: 'row',
      gap: spacing[2],
    },
    editHalfBtn: {
      flex: 1,
      minHeight: 48,
      borderRadius: radii.pill,
      backgroundColor: colors.bg.surface1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
    },
    discardHalfBtn: {
      flex: 1,
      minHeight: 48,
      borderRadius: radii.pill,
      backgroundColor: colors.semantic.dangerSubtle,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
    },
    discardHalfBtnPressed: {
      opacity: 0.8,
    },
  });
}
