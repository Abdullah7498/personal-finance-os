import { useThemedStyles } from '@/ui/theme';
import { useRouter } from 'expo-router';
import {
  CheckCircle2,
  ChevronLeft,
  Eye,
  EyeOff,
  FileArchive,
  FolderOutput,
  FolderSearch,
  Lock,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useFinance } from '@/features/finance/FinanceProvider';
import {
  evaluatePassphraseStrength,
  formatBackupErrorForUser,
  pickExternalBackupFile,
  type CreatedBackupSummary,
  type DecryptedBackupPreview,
  type SavedBackupListItem,
} from '@/features/settings/backupWorkflow';
import { Button, Divider, KeyboardAwareScrollView, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KB`;
  return `${Math.round((kb * 10) / 1024) / 10} MB`;
}

function formatIsoShort(iso: string): string {
  if (!iso) return 'Unknown date';
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

interface SelectedRestoreSource {
  readonly fileName: string;
  readonly bytes: Uint8Array;
}

export function BackupScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const {
    status,
    snapshot,
    createEncryptedBackup,
    listEncryptedBackups,
    readEncryptedBackupBytes,
    exportEncryptedBackupCopy,
    previewEncryptedBackup,
    restoreEncryptedBackup,
  } = useFinance();

  // Create Backup form state
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [showCreatePassphrase, setShowCreatePassphrase] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createdSummary, setCreatedSummary] = useState<CreatedBackupSummary | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  // Saved local backups vault list
  const [savedBackups, setSavedBackups] = useState<readonly SavedBackupListItem[]>([]);
  const [loadingList, setLoadingList] = useState(true);

  // Restore flow state (Verify -> Preview -> Explicit Overwrite Confirm -> Atomic Restore)
  const [selectedSource, setSelectedSource] = useState<SelectedRestoreSource | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [showRestorePassphrase, setShowRestorePassphrase] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [preview, setPreview] = useState<DecryptedBackupPreview | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreSuccess, setRestoreSuccess] = useState<string | null>(null);

  const refreshSavedList = useCallback(async () => {
    setLoadingList(true);
    try {
      const items = await listEncryptedBackups();
      setSavedBackups(items);
    } catch {
      setSavedBackups([]);
    } finally {
      setLoadingList(false);
    }
  }, [listEncryptedBackups]);

  useEffect(() => {
    let active = true;
    listEncryptedBackups()
      .then((items) => {
        if (active) {
          setSavedBackups(items);
          setLoadingList(false);
        }
      })
      .catch(() => {
        if (active) {
          setSavedBackups([]);
          setLoadingList(false);
        }
      });
    return () => {
      active = false;
    };
  }, [listEncryptedBackups]);

  if (status === 'loading' || !snapshot) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Preparing encrypted backup vault
        </Text>
      </SafeAreaView>
    );
  }

  const strength = evaluatePassphraseStrength(passphrase);
  const passphrasesMatch = confirmPassphrase.length > 0 && passphrase === confirmPassphrase;

  const handleCreateBackup = async () => {
    setCreateError(null);
    setExportNotice(null);
    if (!strength.ok) {
      setCreateError(strength.message);
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setCreateError('Passphrases do not match.');
      return;
    }

    setCreating(true);
    try {
      const summary = await createEncryptedBackup(passphrase);
      setCreatedSummary(summary);
      setPassphrase('');
      setConfirmPassphrase('');
      await refreshSavedList();
    } catch (err) {
      setCreateError(formatBackupErrorForUser(err));
    } finally {
      setCreating(false);
    }
  };

  const handleExportCopy = async (fileName: string) => {
    setExportNotice(null);
    setCreateError(null);
    try {
      const res = await exportEncryptedBackupCopy(fileName);
      if (res) {
        setExportNotice(`Encrypted copy exported as ${fileName}.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.toLowerCase().includes('cancel')) {
        setCreateError(formatBackupErrorForUser(err));
      }
    }
  };

  const handleSelectSavedBackup = async (fileName: string) => {
    setRestoreError(null);
    setRestoreSuccess(null);
    setPreview(null);
    setRestorePassphrase('');
    try {
      const bytes = await readEncryptedBackupBytes(fileName);
      setSelectedSource({ fileName, bytes });
    } catch (err) {
      setRestoreError(formatBackupErrorForUser(err));
    }
  };

  const handlePickExternalFile = async () => {
    setRestoreError(null);
    setRestoreSuccess(null);
    setPreview(null);
    setRestorePassphrase('');
    try {
      const picked = await pickExternalBackupFile();
      if (!picked) {
        return;
      }
      setSelectedSource({ fileName: picked.fileName, bytes: picked.bytes });
    } catch (err) {
      setRestoreError(formatBackupErrorForUser(err));
    }
  };

  const handleVerifyBackup = async () => {
    if (!selectedSource) return;
    setRestoreError(null);
    setRestoreSuccess(null);
    setPreview(null);
    if (restorePassphrase.length === 0) {
      setRestoreError('Enter the passphrase used when this backup was created.');
      return;
    }

    setVerifying(true);
    try {
      const result = await previewEncryptedBackup(selectedSource.bytes, restorePassphrase);
      setPreview(result);
    } catch (err) {
      setRestoreError(formatBackupErrorForUser(err));
    } finally {
      setVerifying(false);
    }
  };

  const executeRestoreNow = () => {
    if (!preview) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const counts = restoreEncryptedBackup(preview.snapshot);
      setRestoreSuccess(
        `Restored "${preview.ledgerName}" (${counts.accountCount} accounts, ${counts.transactionCount} entries, ${counts.goalCount} goals).`,
      );
      setPreview(null);
      setSelectedSource(null);
      setRestorePassphrase('');
    } catch (err) {
      setRestoreError(formatBackupErrorForUser(err));
    } finally {
      setRestoring(false);
    }
  };

  const handleConfirmOverwriteRestore = () => {
    if (!preview) return;
    Alert.alert(
      'Overwrite local ledger?',
      `Restoring "${preview.ledgerName}" will replace your current local accounts, transactions, budgets, and goals atomically inside encrypted SQLite.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Overwrite & restore',
          style: 'destructive',
          onPress: executeRestoreNow,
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
        <Text variant="sectionTitle" style={styles.headerTitle}>
          Encrypted backup
        </Text>
        <View style={styles.headerSpacer} />
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Security Guarantees Banner */}
        <Surface level="surface1" radius="md" padding={4} style={styles.infoBanner}>
          <Lock color={colors.accent.primary} size={18} strokeWidth={2} />
          <Text variant="caption" tone="secondary" style={styles.flexText}>
            Encrypted archive, saved only where you choose. Your passphrase is never uploaded.
          </Text>
        </Surface>

        {/* CREATE ENCRYPTED BACKUP */}
        <View style={styles.section}>
          <Text variant="sectionTitle" style={styles.sectionHeading}>
            Create encrypted backup
          </Text>
          <Surface level="surface1" radius="md" padding={5} style={styles.card}>
            <View style={styles.fieldGroup}>
              <View style={styles.fieldHeaderRow}>
                <Text variant="caption" tone="secondary">
                  Backup passphrase (12+ characters)
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showCreatePassphrase ? 'Hide passphrase' : 'Show passphrase'}
                  onPress={() => setShowCreatePassphrase((v) => !v)}
                  style={styles.eyeBtn}
                >
                  {showCreatePassphrase ? (
                    <EyeOff color={colors.text.secondary} size={15} strokeWidth={2} />
                  ) : (
                    <Eye color={colors.text.secondary} size={15} strokeWidth={2} />
                  )}
                </Pressable>
              </View>

              <TextInput
                value={passphrase}
                onChangeText={setPassphrase}
                secureTextEntry={!showCreatePassphrase}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Enter a strong memorable passphrase"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                accessibilityLabel="Backup passphrase"
                style={styles.input}
              />

              <View style={styles.strengthRow}>
                <View
                  style={[
                    styles.strengthDot,
                    {
                      backgroundColor:
                        passphrase.length === 0
                          ? colors.text.disabled
                          : strength.level === 'strong'
                            ? colors.accent.primary
                            : strength.level === 'fair'
                              ? colors.semantic.warning
                              : colors.semantic.danger,
                    },
                  ]}
                />
                <Text
                  variant="caption"
                  tone={
                    passphrase.length === 0
                      ? 'tertiary'
                      : strength.level === 'strong'
                        ? 'accent'
                        : strength.level === 'fair'
                          ? 'warning'
                          : 'danger'
                  }
                  style={styles.flexText}
                >
                  {strength.message}
                </Text>
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                Confirm passphrase
              </Text>
              <TextInput
                value={confirmPassphrase}
                onChangeText={setConfirmPassphrase}
                secureTextEntry={!showCreatePassphrase}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Re-enter passphrase"
                placeholderTextColor={colors.text.tertiary}
                selectionColor={colors.accent.primary}
                accessibilityLabel="Confirm backup passphrase"
                style={styles.input}
              />
            </View>

            {createError ? (
              <Text variant="caption" tone="danger">
                {createError}
              </Text>
            ) : null}

            {creating ? (
              <View style={styles.busyRow}>
                <ActivityIndicator size="small" color={colors.accent.primary} />
                <Text variant="caption" tone="secondary">
                  Securing your backup…
                </Text>
              </View>
            ) : null}

            <Button
              label={creating ? 'Encrypting backup...' : 'Create encrypted backup'}
              variant="primary"
              disabled={creating || !strength.ok || !passphrasesMatch}
              onPress={() => void handleCreateBackup()}
              fullWidth
            />

            {createdSummary ? (
              <Surface level="surface2" radius="sm" padding={4} style={styles.successBox}>
                <View style={styles.successHeader}>
                  <CheckCircle2 color={colors.accent.primary} size={17} strokeWidth={2} />
                  <Text variant="bodyMedium" tone="accent">
                    Encrypted backup verified
                  </Text>
                </View>
                <Text variant="caption" tone="secondary">
                  {createdSummary.fileName} ({formatByteSize(createdSummary.byteLength)} ·{' '}
                  {createdSummary.kdfAlgorithm})
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleExportCopy(createdSummary.fileName)}
                  style={styles.exportPill}
                >
                  <FolderOutput color={colors.accent.primary} size={14} strokeWidth={2} />
                  <Text variant="caption" tone="accent">
                    Save encrypted copy to device folder
                  </Text>
                </Pressable>
                {exportNotice ? (
                  <Text variant="caption" tone="accent">
                    {exportNotice}
                  </Text>
                ) : null}
              </Surface>
            ) : null}
          </Surface>
        </View>

        {/* RESTORE FROM ENCRYPTED BACKUP */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text variant="sectionTitle">Restore encrypted backup</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void handlePickExternalFile()}
              style={styles.pickFilePill}
            >
              <FolderSearch color={colors.accent.primary} size={14} strokeWidth={2} />
              <Text variant="caption" tone="accent">
                Pick file
              </Text>
            </Pressable>
          </View>

          <Surface level="surface1" radius="md" padding={5} style={styles.card}>
            {restoreSuccess ? (
              <View style={styles.successHeader}>
                <ShieldCheck color={colors.accent.primary} size={18} strokeWidth={2} />
                <Text variant="caption" tone="accent" style={styles.flexText}>
                  {restoreSuccess}
                </Text>
              </View>
            ) : null}

            {restoreError ? (
              <View style={styles.errorBanner}>
                <ShieldAlert color={colors.semantic.danger} size={16} strokeWidth={2} />
                <Text variant="caption" tone="danger" style={styles.flexText}>
                  {restoreError}
                </Text>
              </View>
            ) : null}

            {/* Active Verification & Preview Panel */}
            {selectedSource ? (
              <Surface level="surface2" radius="sm" padding={4} style={styles.verifyBox}>
                <View style={styles.fieldHeaderRow}>
                  <Text variant="bodyMedium" numberOfLines={1} style={styles.flexText}>
                    {selectedSource.fileName}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setSelectedSource(null);
                      setPreview(null);
                      setRestorePassphrase('');
                      setRestoreError(null);
                    }}
                  >
                    <Text variant="caption" tone="tertiary">
                      Cancel
                    </Text>
                  </Pressable>
                </View>

                {!preview ? (
                  <>
                    <View style={styles.fieldHeaderRow}>
                      <Text variant="caption" tone="secondary">
                        Enter passphrase to decrypt & verify
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setShowRestorePassphrase((v) => !v)}
                        style={styles.eyeBtn}
                      >
                        {showRestorePassphrase ? (
                          <EyeOff color={colors.text.secondary} size={15} strokeWidth={2} />
                        ) : (
                          <Eye color={colors.text.secondary} size={15} strokeWidth={2} />
                        )}
                      </Pressable>
                    </View>

                    <TextInput
                      value={restorePassphrase}
                      onChangeText={setRestorePassphrase}
                      secureTextEntry={!showRestorePassphrase}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="Backup passphrase"
                      placeholderTextColor={colors.text.tertiary}
                      selectionColor={colors.accent.primary}
                      accessibilityLabel="Restore backup passphrase"
                      style={styles.input}
                    />

                    {verifying ? (
                      <View style={styles.busyRow}>
                        <ActivityIndicator size="small" color={colors.accent.primary} />
                        <Text variant="caption" tone="secondary">
                          Verifying GCM tag and validating financial invariants...
                        </Text>
                      </View>
                    ) : null}

                    <Button
                      label={verifying ? 'Verifying...' : 'Verify backup'}
                      variant="primary"
                      disabled={verifying || restorePassphrase.length === 0}
                      onPress={() => void handleVerifyBackup()}
                      fullWidth
                    />
                  </>
                ) : (
                  <View style={styles.previewBox}>
                    <View style={styles.successHeader}>
                      <ShieldCheck color={colors.accent.primary} size={17} strokeWidth={2} />
                      <Text variant="bodyMedium" tone="accent">
                        Integrity verified · Ready to restore
                      </Text>
                    </View>

                    <View style={styles.previewGrid}>
                      <Text variant="caption" tone="secondary">
                        Ledger: {preview.ledgerName} ({preview.reportingCurrency})
                      </Text>
                      <Text variant="caption" tone="secondary">
                        Exported: {formatIsoShort(preview.exportedAt)}
                      </Text>
                      <Text variant="caption" tone="secondary">
                        Contents: {preview.accountCount} accounts · {preview.transactionCount}{' '}
                        entries · {preview.budgetItemCount} budgets · {preview.goalCount} goals
                      </Text>
                    </View>

                    <Text variant="caption" tone="warning">
                      Restoring overwrites current local ledger records atomically inside encrypted
                      SQLite.
                    </Text>

                    <Button
                      label={restoring ? 'Restoring ledger...' : 'Overwrite & restore ledger'}
                      variant="primary"
                      disabled={restoring}
                      onPress={handleConfirmOverwriteRestore}
                      fullWidth
                    />
                  </View>
                )}
              </Surface>
            ) : null}

            {/* Saved Local Backups List */}
            <View style={styles.vaultHeader}>
              <Text variant="caption" tone="tertiary">
                Saved backups on this device ({savedBackups.length})
              </Text>
            </View>

            {loadingList ? (
              <ActivityIndicator size="small" color={colors.accent.primary} />
            ) : savedBackups.length === 0 ? (
              <Text variant="subhead" tone="secondary">
                No encrypted backups saved on this device yet. Create one above or tap Pick file to
                import an external .pfosbackup archive.
              </Text>
            ) : (
              <View style={styles.vaultList}>
                {savedBackups.map((item, idx) => (
                  <React.Fragment key={item.fileName}>
                    {idx > 0 ? <Divider /> : null}
                    <View style={styles.vaultRow}>
                      <View style={styles.vaultLeft}>
                        <View style={styles.fileIconBox}>
                          <FileArchive color={colors.accent.primary} size={17} strokeWidth={1.85} />
                        </View>
                        <View style={styles.vaultCopy}>
                          <Text variant="bodyMedium" numberOfLines={1}>
                            {item.fileName}
                          </Text>
                          <Text variant="caption" tone="tertiary" numberOfLines={1}>
                            {item.validHeader
                              ? `${formatIsoShort(item.createdAt)} · ${formatByteSize(item.byteLength)}`
                              : 'Corrupted or unrecognized header'}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.vaultActions}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Restore ${item.fileName}`}
                          onPress={() => void handleSelectSavedBackup(item.fileName)}
                          style={styles.restoreChip}
                        >
                          <Text variant="caption" tone="accent">
                            Restore
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  </React.Fragment>
                ))}
              </View>
            )}
          </Surface>
        </View>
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
    },
    headerTitle: {
      flex: 1,
      textAlign: 'center',
    },
    headerSpacer: {
      width: layout.minTouchTarget,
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
    infoBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing[3],
    },
    flexText: {
      flex: 1,
    },
    section: {
      gap: spacing[3],
    },
    sectionHeading: {
      paddingHorizontal: spacing[1],
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing[1],
      gap: spacing[2],
    },
    pickFilePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[1] + 2,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 2,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
    card: {
      gap: spacing[4],
    },
    fieldGroup: {
      gap: spacing[2],
    },
    fieldHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[2],
    },
    eyeBtn: {
      padding: spacing[1],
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
    strengthRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    strengthDot: {
      width: 8,
      height: 8,
      borderRadius: radii.pill,
    },
    busyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2] + 2,
    },
    successBox: {
      gap: spacing[2] + 2,
    },
    successHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    exportPill: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: spacing[1] + 2,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2],
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing[2],
      backgroundColor: colors.semantic.dangerSubtle,
      borderRadius: radii.sm,
      padding: spacing[3],
    },
    verifyBox: {
      gap: spacing[3],
    },
    previewBox: {
      gap: spacing[3],
    },
    previewGrid: {
      gap: spacing[1],
    },
    vaultHeader: {
      paddingTop: spacing[1],
    },
    vaultList: {
      gap: spacing[1],
    },
    vaultRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: spacing[2] + 2,
      gap: spacing[2] + 2,
    },
    vaultLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
      minWidth: 0,
    },
    fileIconBox: {
      width: 36,
      height: 36,
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    vaultCopy: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    vaultActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
    },
    restoreChip: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 2,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
  });
}
