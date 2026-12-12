import { useLocalSearchParams, useRouter } from 'expo-router';
import {
  ArrowLeft,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pencil,
  ReceiptText,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Uuid } from '@/core/ids';
import { absBigInt, createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import { useFinance } from '@/features/finance/FinanceProvider';
import {
  formatSectionDateLabel,
  formatTransactionPresentation,
  formatTransactionTypeLabel,
} from '@/features/finance/formatters';
import { ReceiptViewerModal } from '@/features/receipts/ReceiptViewerModal';
import { formatReceiptFileSize } from '@/features/receipts/receiptWorkflow';
import { Button, Divider, MoneyText, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

export function TransactionDetailScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string }>();
  const {
    snapshot,
    privacyHidden,
    updateTransaction,
    voidTransaction,
    unvoidTransaction,
    deleteTransaction,
    getTransactionRevisions,
    captureAndScanReceipt,
    attachReceiptToTransaction,
    removeReceipt,
    verifyReceiptFileExists,
  } = useFinance();

  const txId = typeof params.id === 'string' ? (params.id as Uuid) : null;
  const stored = useMemo(() => {
    if (!snapshot || !txId) return null;
    return snapshot.transactions.find((t) => t.aggregate.id === txId) ?? null;
  }, [snapshot, txId]);

  const attachedReceipt = useMemo(() => {
    if (!snapshot || !txId) return null;
    return snapshot.receiptsByTransactionId.get(txId) ?? null;
  }, [snapshot, txId]);

  const revisions = useMemo(() => {
    if (!stored) return [];
    try {
      return getTransactionRevisions(stored.aggregate.id);
    } catch {
      return [];
    }
  }, [stored, getTransactionRevisions]);

  const [editing, setEditing] = useState(false);
  const [editDescription, setEditDescription] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editAmountText, setEditAmountText] = useState('');
  const [editCategoryId, setEditCategoryId] = useState<Uuid | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [receiptBusy, setReceiptBusy] = useState(false);
  const [receiptStatusMessage, setReceiptStatusMessage] = useState<string | null>(null);
  const [receiptViewerOpen, setReceiptViewerOpen] = useState(false);
  const [showOcrText, setShowOcrText] = useState(false);
  const [receiptFileVerified, setReceiptFileVerified] = useState<boolean>(false);

  const receiptUri = attachedReceipt?.localPresent ? attachedReceipt.localUri : null;
  useEffect(() => {
    let active = true;
    void verifyReceiptFileExists(receiptUri).then((exists) => {
      if (active) {
        setReceiptFileVerified(exists);
      }
    });
    return () => {
      active = false;
    };
  }, [receiptUri, verifyReceiptFileExists]);

  if (!snapshot || !stored) {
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
          <Text variant="sectionTitle">Transaction</Text>
          <View style={styles.topBarSpacer} />
        </View>
        <View style={styles.missingWrap}>
          <Surface level="surface1" radius="md" padding={5} style={styles.missingCard}>
            <Text variant="sectionTitle">Transaction not found</Text>
            <Text variant="subhead" tone="secondary">
              This entry may have been deleted from your local ledger.
            </Text>
            <Button label="Go back" variant="secondary" onPress={() => router.back()} />
          </Surface>
        </View>
      </SafeAreaView>
    );
  }

  const tx = stored.aggregate;
  const vm = formatTransactionPresentation(stored, snapshot.accountsById, snapshot.categoriesById);
  const isSingleLine = tx.lines.length === 1;
  const primaryLine = tx.lines[0]!;
  const canEditCategory =
    isSingleLine && (tx.type === 'expense' || tx.type === 'income' || tx.type === 'refund');
  const canAttachReceipt = tx.type === 'expense' || tx.type === 'income' || tx.type === 'refund';
  const matchingCategories = snapshot.categories.filter((c) => {
    if (tx.type === 'income') return c.kind === 'income';
    if (tx.type === 'expense' || tx.type === 'refund') return c.kind === 'expense';
    return false;
  });

  const startEditing = () => {
    setEditDescription(tx.description ?? '');
    setEditNotes(tx.notes ?? '');
    setEditDate(tx.localDate);
    setEditCategoryId(primaryLine.categoryId);
    if (isSingleLine) {
      const parts = formatMoneyParts(
        createMoney(absBigInt(primaryLine.amountMinor), primaryLine.currency),
        { currencyDisplay: 'none', grouping: 'intl', hideZeroMinor: false },
      );
      setEditAmountText(parts.formatted.replace(/,/g, ''));
    }
    setFormError(null);
    setEditing(true);
  };

  const handleSaveEdit = () => {
    setFormError(null);
    if (!isValidIsoLocalDate(editDate.trim())) {
      setFormError('Enter a valid calendar date in YYYY-MM-DD format.');
      return;
    }

    try {
      let nextAmountMinor: bigint | undefined;
      if (isSingleLine) {
        const parsed = parseMoneyInput(editAmountText, primaryLine.currency);
        if (parsed.amountMinor <= 0n) {
          setFormError('Amount must be greater than zero.');
          return;
        }
        nextAmountMinor = parsed.amountMinor;
      }

      updateTransaction(tx.id, {
        description: editDescription,
        notes: editNotes,
        localDate: editDate.trim(),
        categoryId: canEditCategory && editCategoryId ? editCategoryId : undefined,
        amountMinorPositive: nextAmountMinor,
      });
      setEditing(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save changes.');
    }
  };

  const handleAttachOrReplaceReceipt = async (sourceMode: 'camera' | 'library') => {
    if (receiptBusy) return;
    setReceiptBusy(true);
    setReceiptStatusMessage(null);
    setFormError(null);

    try {
      const result = await captureAndScanReceipt(sourceMode, primaryLine.currency);
      if (result.status === 'cancelled') {
        return;
      }
      if (result.status === 'permission_denied' || result.status === 'error') {
        setReceiptStatusMessage(result.message);
        return;
      }

      await attachReceiptToTransaction(tx.id, result.staged);
      setReceiptStatusMessage(
        result.staged.ocrText
          ? 'Receipt saved privately on device and scanned with offline OCR.'
          : (result.staged.ocrNotice ?? 'Receipt saved privately on device.'),
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to attach receipt.');
    } finally {
      setReceiptBusy(false);
    }
  };

  const handleRemoveReceiptConfirm = () => {
    if (!attachedReceipt) return;
    Alert.alert(
      'Remove receipt?',
      'This deletes the local receipt photo and removes the attachment from this transaction.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            setReceiptBusy(true);
            void removeReceipt(attachedReceipt.id)
              .then(() => {
                setShowOcrText(false);
                setReceiptStatusMessage('Receipt removed from device.');
              })
              .catch((err) => {
                setFormError(err instanceof Error ? err.message : 'Unable to remove receipt.');
              })
              .finally(() => {
                setReceiptBusy(false);
              });
          },
        },
      ],
    );
  };

  const handleToggleVoid = () => {
    try {
      if (tx.status === 'void') {
        unvoidTransaction(tx.id);
      } else {
        voidTransaction(tx.id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to update transaction status.');
    }
  };

  const handleDeleteConfirm = () => {
    Alert.alert(
      'Delete transaction',
      attachedReceipt
        ? 'This removes the entry from your balances and deletes its local receipt photo. Revision history is preserved for audit safety.'
        : 'This removes the entry from your balances and activity. Revision history is preserved for audit safety.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            deleteTransaction(tx.id);
            router.back();
          },
        },
      ],
    );
  };

  const IconComponent = vm.icon;

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      {/* Top bar */}
      <View style={styles.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
        >
          <ArrowLeft color={colors.text.primary} size={20} strokeWidth={1.75} />
        </Pressable>

        <Text variant="sectionTitle">{editing ? 'Edit entry' : 'Details'}</Text>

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
            accessibilityLabel="Edit transaction"
            onPress={startEditing}
            style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
          >
            <Pencil color={colors.text.primary} size={18} strokeWidth={1.75} />
          </Pressable>
        )}
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Hero amount */}
        <View style={styles.heroBlock}>
          <View style={styles.heroIconWrap}>
            <IconComponent color={vm.iconColor} size={22} strokeWidth={1.75} />
          </View>
          <MoneyText
            variant="balanceHero"
            kind={vm.isVoid ? 'neutral' : vm.signKind}
            currencyLabel={vm.currencyLabel}
            majorFormatted={vm.majorFormatted}
            minorFormatted={vm.minorFormatted}
            privacyHidden={privacyHidden}
          />
          <View style={styles.badgeRow}>
            <View style={styles.badge}>
              <Text variant="caption" tone="secondary">
                {formatTransactionTypeLabel(tx.type)}
              </Text>
            </View>
            <View style={[styles.badge, tx.status === 'void' ? styles.voidBadge : undefined]}>
              <Text variant="caption" tone={tx.status === 'void' ? 'danger' : 'accent'}>
                {tx.status === 'void' ? 'Voided' : tx.status === 'pending' ? 'Pending' : 'Cleared'}
              </Text>
            </View>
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
            {isSingleLine ? (
              <View style={styles.fieldGroup}>
                <Text variant="caption" tone="secondary">
                  Amount ({primaryLine.currency})
                </Text>
                <TextInput
                  value={editAmountText}
                  onChangeText={setEditAmountText}
                  keyboardType="decimal-pad"
                  placeholder="0"
                  placeholderTextColor={colors.text.tertiary}
                  style={styles.textInput}
                />
              </View>
            ) : null}

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Description
              </Text>
              <TextInput
                value={editDescription}
                onChangeText={setEditDescription}
                placeholder="Merchant or description"
                placeholderTextColor={colors.text.tertiary}
                style={styles.textInput}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Date (YYYY-MM-DD)
              </Text>
              <TextInput
                value={editDate}
                onChangeText={setEditDate}
                placeholder="2026-12-11"
                placeholderTextColor={colors.text.tertiary}
                autoCapitalize="none"
                style={styles.textInput}
              />
            </View>

            {canEditCategory ? (
              <View style={styles.fieldGroup}>
                <Text variant="caption" tone="secondary">
                  Category
                </Text>
                <View style={styles.chipWrap}>
                  {matchingCategories.map((cat) => {
                    const selected = editCategoryId === cat.id;
                    return (
                      <Pressable
                        key={cat.id}
                        accessibilityRole="button"
                        onPress={() => setEditCategoryId(cat.id)}
                        style={[styles.chip, selected ? styles.chipActive : undefined]}
                      >
                        <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                          {cat.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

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
            {/* Metadata details */}
            <Surface level="surface1" radius="md" style={styles.detailCard}>
              <View style={styles.detailRow}>
                <Text variant="subhead" tone="secondary">
                  Description
                </Text>
                <Text variant="body" style={styles.detailValue}>
                  {tx.description ?? vm.title}
                </Text>
              </View>
              <Divider insetLeft={spacing[4]} />

              <View style={styles.detailRow}>
                <Text variant="subhead" tone="secondary">
                  Date
                </Text>
                <Text variant="body" style={styles.detailValue}>
                  {formatSectionDateLabel(tx.localDate)} ({tx.localDate})
                </Text>
              </View>
              <Divider insetLeft={spacing[4]} />

              {tx.lines.map((line, idx) => {
                const acc = snapshot.accountsById.get(line.accountId);
                const cat = line.categoryId ? snapshot.categoriesById.get(line.categoryId) : null;
                const nativeParts = formatMoneyParts(
                  createMoney(absBigInt(line.amountMinor), line.currency),
                );
                const repParts = formatMoneyParts(
                  createMoney(absBigInt(line.reportingAmountMinor), line.reportingCurrency),
                );
                const legLabel =
                  line.role === 'transfer_out'
                    ? 'From account'
                    : line.role === 'transfer_in'
                      ? 'To account'
                      : tx.lines.length > 1
                        ? `Line ${idx + 1}`
                        : 'Account';

                return (
                  <React.Fragment key={line.id}>
                    <View style={styles.detailRow}>
                      <Text variant="subhead" tone="secondary">
                        {legLabel}
                      </Text>
                      <View style={styles.detailValueRight}>
                        <Text variant="body">{acc?.name ?? 'Account'}</Text>
                        {cat ? (
                          <Text variant="caption" tone="secondary">
                            {cat.name}
                          </Text>
                        ) : null}
                        {line.currency !== line.reportingCurrency && !privacyHidden ? (
                          <Text variant="caption" tone="tertiary">
                            {nativeParts.formatted} at 1 {line.currency} = {line.fxRate}{' '}
                            {line.reportingCurrency} ({repParts.formatted})
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    {idx < tx.lines.length - 1 ? <Divider insetLeft={spacing[4]} /> : null}
                  </React.Fragment>
                );
              })}

              {tx.notes ? (
                <>
                  <Divider insetLeft={spacing[4]} />
                  <View style={styles.detailRow}>
                    <Text variant="subhead" tone="secondary">
                      Notes
                    </Text>
                    <Text variant="body" style={styles.detailValue}>
                      {tx.notes}
                    </Text>
                  </View>
                </>
              ) : null}
            </Surface>

            {/* Offline Receipt Attachment & Viewer */}
            {canAttachReceipt || attachedReceipt ? (
              <View style={styles.section}>
                <Text variant="sectionTitle" style={styles.sectionHeading}>
                  Receipt
                </Text>
                <Surface level="surface1" radius="md" padding={4} style={styles.receiptCard}>
                  {attachedReceipt ? (
                    <View style={styles.receiptAttachedWrap}>
                      <View style={styles.receiptTopRow}>
                        {receiptUri && receiptFileVerified ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Open full-screen receipt"
                            onPress={() => setReceiptViewerOpen(true)}
                          >
                            <Image
                              source={{ uri: receiptUri }}
                              style={styles.receiptThumb}
                              resizeMode="cover"
                            />
                          </Pressable>
                        ) : (
                          <View style={styles.receiptThumbPlaceholder}>
                            <ReceiptText color={colors.text.tertiary} size={24} strokeWidth={1.5} />
                          </View>
                        )}

                        <View style={styles.receiptMetaCol}>
                          <Text variant="bodyMedium">
                            {receiptUri && receiptFileVerified
                              ? 'Local receipt photo'
                              : 'Receipt metadata preserved'}
                          </Text>
                          <Text variant="caption" tone="secondary">
                            {formatReceiptFileSize(attachedReceipt.byteSize)} ·{' '}
                            {attachedReceipt.ocrStatus === 'done'
                              ? 'On-device OCR complete'
                              : attachedReceipt.ocrStatus === 'skipped'
                                ? 'Stored locally'
                                : 'OCR unavailable'}
                          </Text>
                          {!receiptFileVerified ? (
                            <Text variant="caption" tone="tertiary">
                              Image file stored on original device only.
                            </Text>
                          ) : (
                            <Text variant="caption" tone="accent">
                              Tap photo to view full screen
                            </Text>
                          )}
                        </View>
                      </View>

                      {attachedReceipt.ocrText ? (
                        <View style={styles.ocrBlock}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={
                              showOcrText ? 'Hide extracted OCR text' : 'Show extracted OCR text'
                            }
                            onPress={() => setShowOcrText((prev) => !prev)}
                            style={styles.ocrToggleRow}
                          >
                            <Text variant="caption" tone="secondary">
                              Extracted OCR text
                            </Text>
                            {showOcrText ? (
                              <ChevronUp color={colors.text.secondary} size={16} />
                            ) : (
                              <ChevronDown color={colors.text.secondary} size={16} />
                            )}
                          </Pressable>
                          {showOcrText ? (
                            <View style={styles.ocrTextBox}>
                              <Text variant="caption" tone="secondary">
                                {attachedReceipt.ocrText}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      ) : null}

                      <View style={styles.receiptBtnRow}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="Replace receipt from camera"
                          disabled={receiptBusy}
                          onPress={() => void handleAttachOrReplaceReceipt('camera')}
                          style={({ pressed }) => [
                            styles.receiptPillBtn,
                            pressed ? styles.receiptPillBtnPressed : undefined,
                          ]}
                        >
                          <Camera color={colors.text.primary} size={14} strokeWidth={1.75} />
                          <Text variant="caption">Retake</Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="Replace receipt from gallery"
                          disabled={receiptBusy}
                          onPress={() => void handleAttachOrReplaceReceipt('library')}
                          style={({ pressed }) => [
                            styles.receiptPillBtn,
                            pressed ? styles.receiptPillBtnPressed : undefined,
                          ]}
                        >
                          <ImageIcon color={colors.text.primary} size={14} strokeWidth={1.75} />
                          <Text variant="caption">Replace</Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="Remove receipt"
                          disabled={receiptBusy}
                          onPress={handleRemoveReceiptConfirm}
                          style={({ pressed }) => [
                            styles.receiptDangerPillBtn,
                            pressed ? styles.dangerRowBtnPressed : undefined,
                          ]}
                        >
                          <Trash2 color={colors.semantic.danger} size={14} strokeWidth={1.75} />
                          <Text variant="caption" tone="danger">
                            Remove
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : (
                    <View style={styles.receiptEmptyWrap}>
                      <View style={styles.receiptEmptyMeta}>
                        <Text variant="bodyMedium">No receipt attached</Text>
                        <Text variant="caption" tone="secondary">
                          Attach a photo privately on this device with free offline OCR.
                        </Text>
                      </View>
                      {receiptBusy ? (
                        <View style={styles.receiptBusyRow}>
                          <ActivityIndicator size="small" color={colors.accent.primary} />
                          <Text variant="caption" tone="accent">
                            Saving & scanning receipt…
                          </Text>
                        </View>
                      ) : (
                        <View style={styles.receiptBtnRow}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Take receipt photo"
                            onPress={() => void handleAttachOrReplaceReceipt('camera')}
                            style={({ pressed }) => [
                              styles.receiptAccentPillBtn,
                              pressed ? styles.receiptPillBtnPressed : undefined,
                            ]}
                          >
                            <Camera color={colors.accent.primary} size={15} strokeWidth={1.75} />
                            <Text variant="caption" tone="accent">
                              Take photo
                            </Text>
                          </Pressable>

                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Choose receipt photo"
                            onPress={() => void handleAttachOrReplaceReceipt('library')}
                            style={({ pressed }) => [
                              styles.receiptPillBtn,
                              pressed ? styles.receiptPillBtnPressed : undefined,
                            ]}
                          >
                            <ImageIcon color={colors.text.primary} size={15} strokeWidth={1.75} />
                            <Text variant="caption">Choose photo</Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  )}

                  {receiptStatusMessage ? (
                    <Text variant="caption" tone="accent" style={styles.receiptStatusNote}>
                      {receiptStatusMessage}
                    </Text>
                  ) : null}
                </Surface>
              </View>
            ) : null}

            {/* Audit revisions */}
            {revisions.length > 0 ? (
              <View style={styles.section}>
                <Text variant="sectionTitle" style={styles.sectionHeading}>
                  History
                </Text>
                <Surface level="surface1" radius="md" style={styles.detailCard}>
                  {revisions.map((rev, idx) => (
                    <React.Fragment key={rev.id}>
                      <View style={styles.detailRow}>
                        <View style={styles.revTitleRow}>
                          <Check color={colors.accent.primary} size={14} strokeWidth={2} />
                          <Text variant="subhead">
                            Revision {rev.revision} ({rev.reason})
                          </Text>
                        </View>
                        <Text variant="caption" tone="tertiary">
                          {new Date(rev.createdAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </Text>
                      </View>
                      {idx < revisions.length - 1 ? <Divider insetLeft={spacing[4]} /> : null}
                    </React.Fragment>
                  ))}
                </Surface>
              </View>
            ) : null}

            {/* Action buttons */}
            <View style={styles.actionsBlock}>
              <Pressable
                accessibilityRole="button"
                onPress={handleToggleVoid}
                style={({ pressed }) => [
                  styles.actionRowBtn,
                  pressed ? styles.actionRowBtnPressed : undefined,
                ]}
              >
                <RotateCcw color={colors.text.primary} size={18} strokeWidth={1.75} />
                <Text variant="bodyMedium">
                  {tx.status === 'void' ? 'Restore transaction' : 'Void transaction'}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={handleDeleteConfirm}
                style={({ pressed }) => [
                  styles.dangerRowBtn,
                  pressed ? styles.dangerRowBtnPressed : undefined,
                ]}
              >
                <Trash2 color={colors.semantic.danger} size={18} strokeWidth={1.75} />
                <Text variant="bodyMedium" tone="danger">
                  Delete transaction
                </Text>
              </Pressable>
            </View>
          </>
        )}
      </ScrollView>

      <ReceiptViewerModal
        visible={receiptViewerOpen}
        uri={receiptFileVerified ? receiptUri : null}
        title={tx.description ?? vm.title}
        subtitle={
          attachedReceipt
            ? `${tx.localDate} · ${formatReceiptFileSize(attachedReceipt.byteSize)}`
            : null
        }
        onClose={() => setReceiptViewerOpen(false)}
      />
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
    gap: spacing[2],
    paddingVertical: spacing[3],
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
  badgeRow: {
    flexDirection: 'row',
    gap: spacing[2],
  },
  badge: {
    paddingHorizontal: spacing[3],
    paddingVertical: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
  },
  voidBadge: {
    backgroundColor: colors.semantic.dangerSubtle,
  },
  errorBanner: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.semantic.danger,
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
  detailValueRight: {
    flex: 1,
    alignItems: 'flex-end',
    gap: 2,
  },
  section: {
    gap: spacing[2],
  },
  sectionHeading: {
    paddingHorizontal: spacing[1],
  },
  receiptCard: {
    gap: spacing[3],
  },
  receiptAttachedWrap: {
    gap: spacing[3],
  },
  receiptTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  receiptThumb: {
    width: 72,
    height: 92,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
  },
  receiptThumbPlaceholder: {
    width: 72,
    height: 92,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  receiptMetaCol: {
    flex: 1,
    gap: 4,
  },
  ocrBlock: {
    backgroundColor: colors.bg.surface2,
    borderRadius: radii.sm,
    padding: spacing[3],
    gap: spacing[2],
  },
  ocrToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  ocrTextBox: {
    paddingTop: spacing[1],
  },
  receiptEmptyWrap: {
    gap: spacing[3],
  },
  receiptEmptyMeta: {
    gap: 4,
  },
  receiptBusyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  receiptBtnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
  },
  receiptAccentPillBtn: {
    minHeight: 38,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  receiptPillBtn: {
    minHeight: 38,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  receiptPillBtnPressed: {
    backgroundColor: colors.bg.surface3,
  },
  receiptDangerPillBtn: {
    minHeight: 38,
    paddingHorizontal: spacing[3],
    borderRadius: radii.pill,
    backgroundColor: colors.semantic.dangerSubtle,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  receiptStatusNote: {
    paddingTop: 2,
  },
  revTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  editCard: {
    gap: spacing[4],
  },
  fieldGroup: {
    gap: spacing[2],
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
    minHeight: 80,
    textAlignVertical: 'top',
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
  actionsBlock: {
    gap: spacing[2],
  },
  actionRowBtn: {
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  actionRowBtnPressed: {
    backgroundColor: colors.bg.surface3,
  },
  dangerRowBtn: {
    minHeight: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.semantic.dangerSubtle,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
  },
  dangerRowBtnPressed: {
    opacity: 0.8,
  },
});
