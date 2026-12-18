import { useTheme, useThemedStyles } from '@/ui/theme';
import { useRouter, type Href } from 'expo-router';
import {
  ChevronLeft,
  ChevronRight,
  Database,
  EyeOff,
  FolderCog,
  KeyRound,
  Lock,
  RotateCcw,
  Sun,
  Moon,
  Smartphone,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react-native';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { CurrencyCode } from '@/core/currency';
import { useFinance } from '@/features/finance/FinanceProvider';
import { formatCurrencyHint } from '@/features/finance/formatters';
import {
  evaluatePassphraseStrength,
  formatBackupErrorForUser,
} from '@/features/settings/backupWorkflow';
import { Button, Divider, KeyboardAwareScrollView, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

const REPORTING_CURRENCIES: readonly CurrencyCode[] = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR'];

function formatTimestampShort(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return `${dt.toISOString().slice(0, 10)} ${dt.toISOString().slice(11, 16)} UTC`;
}

export function SettingsScreen() {
  const { themePreference, setThemePreference } = useTheme();
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const {
    status,
    errorMessage,
    snapshot,
    retryOpen,
    loadDemoData,
    updateLedgerPreferences,
    setPrivacyHideAmountsDefault,
    resetLocalLedgerWithSafetyBackup,
    authIdentity,
    isAuthenticated,
    syncStatus,
    pendingOutboxCount,
    syncErrorMessage,
    unclaimedLocalLedger,
    signOut,
    syncNow,
    claimLocalOfflineLedger,
    dismissClaimPrompt,
    deleteCloudAccount,
  } = useFinance();

  const [editingLedgerName, setEditingLedgerName] = useState(false);
  const [ledgerNameInput, setLedgerNameInput] = useState('');
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTypedText, setDeleteTypedText] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteFeedback, setDeleteFeedback] = useState<string | null>(null);
  const [claimBusy, setClaimBusy] = useState(false);

  const initials = (() => {
    const src = authIdentity?.displayName || authIdentity?.email || 'PF';
    const parts = src
      .trim()
      .split(/[\s@._-]+/)
      .filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]?.[0] ?? 'P'}${parts[1]?.[0] ?? 'F'}`.toUpperCase();
    }
    return src.slice(0, 2).toUpperCase();
  })();

  const syncLabel = (() => {
    if (!isAuthenticated) return 'Local-Only';
    if (syncStatus === 'syncing') return 'Syncing...';
    if (pendingOutboxCount > 0) return `Offline — ${pendingOutboxCount} changes queued`;
    if (syncStatus === 'offline') return 'Offline — All changes saved locally';
    return 'Synced';
  })();
  const [prefsNotice, setPrefsNotice] = useState<string | null>(null);

  // Guarded reset panel state (strictly behind M4-A runWithDestructiveExportGate)
  const [showResetPanel, setShowResetPanel] = useState(false);
  const [resetPassphrase, setResetPassphrase] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetSuccess, setResetSuccess] = useState<string | null>(null);

  if (status === 'loading') {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Loading settings
        </Text>
      </SafeAreaView>
    );
  }

  if (status === 'error' || !snapshot) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <Text variant="sectionTitle">Unable to load settings</Text>
        <Text variant="subhead" tone="secondary" style={styles.centerSubtitle}>
          {errorMessage ?? 'The encrypted local database could not be unlocked.'}
        </Text>
        <Button label="Try again" variant="primary" onPress={retryOpen} />
      </SafeAreaView>
    );
  }

  const hasTransactions = snapshot.transactions.length > 0;
  const hasOnlyDefaultCashWallet =
    snapshot.accounts.length === 1 &&
    snapshot.accounts[0]?.account.kind === 'cash' &&
    snapshot.accounts[0]?.account.name === 'Cash Wallet' &&
    snapshot.accounts[0]?.balance.totalBalance.amountMinor === 0n;
  const hasAnyUserData =
    (snapshot.accounts.length > 0 && !hasOnlyDefaultCashWallet) ||
    snapshot.archivedAccounts.length > 0 ||
    snapshot.transactions.length > 0 ||
    snapshot.savingsGoals.length > 0 ||
    snapshot.budgetItems.length > 0 ||
    snapshot.monthlyBudget !== null;

  const expenseCatCount = snapshot.categories.filter((c) => c.kind === 'expense').length;
  const incomeCatCount = snapshot.categories.filter((c) => c.kind === 'income').length;
  const resetStrength = evaluatePassphraseStrength(resetPassphrase);

  const handleSaveLedgerName = () => {
    setPrefsError(null);
    setPrefsNotice(null);
    try {
      updateLedgerPreferences({ name: ledgerNameInput });
      setEditingLedgerName(false);
      setPrefsNotice('Ledger name updated.');
    } catch (err) {
      setPrefsError(err instanceof Error ? err.message : 'Could not update ledger name.');
    }
  };

  const handleSelectReportingCurrency = (code: CurrencyCode) => {
    if (code === snapshot.ledger.reportingCurrency) return;
    setPrefsError(null);
    setPrefsNotice(null);
    try {
      updateLedgerPreferences({ reportingCurrency: code });
      setPrefsNotice(`Reporting currency updated to ${code}.`);
    } catch (err) {
      setPrefsError(err instanceof Error ? err.message : 'Could not change reporting currency.');
    }
  };

  const handleExecuteGuardedReset = async () => {
    setResetError(null);
    setResetSuccess(null);
    if (!resetStrength.ok) {
      setResetError(resetStrength.message);
      return;
    }

    setResetBusy(true);
    try {
      const outcome = await resetLocalLedgerWithSafetyBackup(resetPassphrase, 'export_and_proceed');
      if (!outcome.executed) {
        setResetError(outcome.message);
        return;
      }
      setResetPassphrase('');
      setShowResetPanel(false);
      setResetSuccess(
        `Local ledger reset complete. Verified safety backup saved as ${outcome.result.safetyBackupFileName}.`,
      );
    } catch (err) {
      setResetError(formatBackupErrorForUser(err));
    } finally {
      setResetBusy(false);
    }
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
          Settings
        </Text>
        <View style={styles.headerSpacer} />
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* User Profile & Cloud Sync */}
        <Surface level="surface1" radius="md" padding={5} style={styles.summaryCard}>
          {isAuthenticated && authIdentity ? (
            <>
              <View style={styles.summaryTopRow}>
                <View style={styles.avatarCircle}>
                  <Text variant="sectionTitle" tone="accent">
                    {initials}
                  </Text>
                </View>
                <View style={styles.summaryCopy}>
                  <Text variant="sectionTitle">
                    {authIdentity.displayName || authIdentity.email || 'Cloud Account'}
                  </Text>
                  {authIdentity.email ? (
                    <Text variant="caption" tone="secondary">
                      {authIdentity.email}
                    </Text>
                  ) : null}
                  <Text variant="caption" tone={pendingOutboxCount > 0 ? 'secondary' : 'accent'}>
                    {syncLabel}
                  </Text>
                </View>
              </View>

              {syncErrorMessage ? (
                <Text variant="caption" tone="secondary">
                  {syncErrorMessage}
                </Text>
              ) : null}

              {unclaimedLocalLedger?.hasUnclaimedData ? (
                <Surface level="surface2" radius="md" padding={4} style={styles.claimBanner}>
                  <Text variant="caption" tone="accent">
                    UNCLAIMED OFFLINE LEDGER DETECTED
                  </Text>
                  <Text variant="body" tone="secondary">
                    Found {unclaimedLocalLedger.accountCount} account(s) and{' '}
                    {unclaimedLocalLedger.transactionCount} transaction(s) in your offline vault.
                  </Text>
                  <View style={styles.resetActions}>
                    <Button
                      label={
                        claimBusy ? 'Claiming...' : 'Claim local offline ledger into my account'
                      }
                      onPress={() => {
                        setClaimBusy(true);
                        void claimLocalOfflineLedger().finally(() => setClaimBusy(false));
                      }}
                      disabled={claimBusy}
                    />
                    <Button
                      label="Keep separate"
                      variant="ghost"
                      onPress={() => void dismissClaimPrompt()}
                      disabled={claimBusy}
                    />
                  </View>
                </Surface>
              ) : null}

              <View style={styles.resetActions}>
                <Button
                  label={syncStatus === 'syncing' ? 'Syncing...' : 'Sync Now'}
                  variant="secondary"
                  onPress={() => void syncNow()}
                  disabled={syncStatus === 'syncing'}
                />
                <Button label="Sign Out" variant="ghost" onPress={() => void signOut()} />
                <Button
                  label="Delete Cloud Account"
                  variant="ghost"
                  onPress={() => {
                    setDeleteConfirmOpen((v) => !v);
                    setDeleteFeedback(null);
                  }}
                />
              </View>

              {deleteConfirmOpen ? (
                <Surface level="surface2" radius="md" padding={4} style={styles.claimBanner}>
                  <Text variant="caption" tone="danger">
                    PERMANENT CLOUD ACCOUNT DELETION
                  </Text>
                  <Text variant="body" tone="secondary">
                    Type DELETE to permanently delete your cloud account and sole-owner cloud
                    ledgers.
                  </Text>
                  <TextInput
                    value={deleteTypedText}
                    onChangeText={setDeleteTypedText}
                    placeholder="Type DELETE"
                    placeholderTextColor={colors.text.tertiary}
                    style={styles.deleteInput}
                    autoCapitalize="characters"
                  />
                  {deleteFeedback ? (
                    <Text variant="caption" tone="danger">
                      {deleteFeedback}
                    </Text>
                  ) : null}
                  <Button
                    label={deleteBusy ? 'Deleting...' : 'Confirm Delete Cloud Account'}
                    variant="secondary"
                    disabled={deleteBusy || deleteTypedText.trim() !== 'DELETE'}
                    onPress={() => {
                      setDeleteBusy(true);
                      setDeleteFeedback(null);
                      void deleteCloudAccount()
                        .then((res) => {
                          if (!res.ok) {
                            setDeleteFeedback(res.message ?? 'Deletion failed.');
                          } else {
                            setDeleteConfirmOpen(false);
                            setDeleteTypedText('');
                          }
                        })
                        .finally(() => setDeleteBusy(false));
                    }}
                  />
                </Surface>
              ) : null}
            </>
          ) : (
            <>
              <View style={styles.summaryTopRow}>
                <View style={styles.avatarCircle}>
                  <Text variant="sectionTitle" tone="accent">
                    LO
                  </Text>
                </View>
                <View style={styles.summaryCopy}>
                  <Text variant="sectionTitle">Local-Only Vault</Text>
                  <Text variant="caption" tone="secondary">
                    Encrypted on this device. Sign in to back up and sync receipts & ledgers.
                  </Text>
                </View>
              </View>
              <Button
                label="Sign In or Create Account"
                onPress={() => router.push('/auth/login' as Href)}
              />
            </>
          )}
        </Surface>

        {/* Local Encrypted Ledger Summary */}
        <Surface level="surface1" radius="md" padding={5} style={styles.summaryCard}>
          <View style={styles.summaryTopRow}>
            <View style={styles.shieldBox}>
              <Lock color={colors.accent.primary} size={20} strokeWidth={2} />
            </View>
            <View style={styles.summaryCopy}>
              <Text variant="sectionTitle">{snapshot.ledger.name}</Text>
              <Text variant="caption" tone="accent">
                Encrypted · On this device
              </Text>
            </View>
          </View>

          <View style={styles.statsGrid}>
            <View style={styles.statCell}>
              <Text variant="sectionTitle" style={styles.tabularText}>
                {snapshot.accounts.length}
              </Text>
              <Text variant="caption" tone="tertiary">
                Accounts
              </Text>
            </View>
            <View style={styles.statCell}>
              <Text variant="sectionTitle" style={styles.tabularText}>
                {snapshot.transactions.length}
              </Text>
              <Text variant="caption" tone="tertiary">
                Entries
              </Text>
            </View>
            <View style={styles.statCell}>
              <Text variant="sectionTitle" style={styles.tabularText}>
                {snapshot.budgetItems.length}
              </Text>
              <Text variant="caption" tone="tertiary">
                Budgets
              </Text>
            </View>
            <View style={styles.statCell}>
              <Text variant="sectionTitle" style={styles.tabularText}>
                {snapshot.savingsGoals.length}
              </Text>
              <Text variant="caption" tone="tertiary">
                Goals
              </Text>
            </View>
          </View>
        </Surface>

        {/* Encrypted Local Backup & Restore Entry */}
        <View style={styles.section}>
          <Text variant="sectionTitle" style={styles.sectionHeading}>
            Security & backups
          </Text>
          <Surface level="surface1" radius="md" padding={5} style={styles.card}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open backups"
              onPress={() => router.push('/backup')}
              style={({ pressed }) => [styles.navRow, pressed ? styles.rowPressed : undefined]}
            >
              <View style={styles.rowLeft}>
                <View style={styles.accentIconBox}>
                  <KeyRound color={colors.accent.primary} size={18} strokeWidth={2} />
                </View>
                <View style={styles.rowCopy}>
                  <Text variant="bodyMedium" numberOfLines={1}>
                    Backups
                  </Text>
                  <Text variant="caption" tone="tertiary" numberOfLines={1}>
                    {snapshot.preferences.lastBackupAt
                      ? `Last backup ${formatTimestampShort(snapshot.preferences.lastBackupAt)}`
                      : 'Create or restore a secure copy'}
                  </Text>
                </View>
              </View>
              <ChevronRight color={colors.text.tertiary} size={18} strokeWidth={1.8} />
            </Pressable>
          </Surface>
        </View>

        {/* Ledger & Display Preferences */}
        <View style={styles.section}>
          <Text variant="sectionTitle" style={styles.sectionHeading}>
            Ledger & display
          </Text>
          <Surface level="surface1" radius="md" padding={5} style={styles.card}>
            <View style={styles.prefBlock}>
              <View style={styles.prefHeaderRow}>
                <View style={styles.rowCopy}>
                  <Text variant="bodyMedium">Appearance</Text>
                  <Text variant="caption" tone="tertiary">
                    Choose light, dark, or follow your device
                  </Text>
                </View>
              </View>
              <View style={styles.themeChoices}>
                {(
                  [
                    ['light', 'Light', Sun],
                    ['dark', 'Dark', Moon],
                    ['system', 'System', Smartphone],
                  ] as const
                ).map(([mode, label, Icon]) => {
                  const selected = themePreference === mode;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setThemePreference(mode)}
                      style={[styles.themeChoice, selected ? styles.themeChoiceActive : undefined]}
                    >
                      <Icon
                        color={selected ? colors.accent.primary : colors.text.secondary}
                        size={18}
                        strokeWidth={1.8}
                      />
                      <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <Divider />

            {/* Ledger name */}
            <View style={styles.prefBlock}>
              <View style={styles.prefHeaderRow}>
                <View style={styles.rowCopy}>
                  <Text variant="bodyMedium">Ledger name</Text>
                  <Text variant="caption" tone="tertiary">
                    {snapshot.ledger.name}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setLedgerNameInput(snapshot.ledger.name);
                    setEditingLedgerName((prev) => !prev);
                    setPrefsError(null);
                  }}
                  style={styles.smallPill}
                >
                  <Text variant="caption" tone="accent">
                    {editingLedgerName ? 'Close' : 'Edit'}
                  </Text>
                </Pressable>
              </View>

              {editingLedgerName ? (
                <View style={styles.inlineEditRow}>
                  <TextInput
                    value={ledgerNameInput}
                    onChangeText={setLedgerNameInput}
                    maxLength={60}
                    placeholder="Personal"
                    placeholderTextColor={colors.text.tertiary}
                    selectionColor={colors.accent.primary}
                    accessibilityLabel="Ledger name"
                    style={styles.input}
                  />
                  <Button label="Save name" variant="primary" onPress={handleSaveLedgerName} />
                </View>
              ) : null}
            </View>

            <Divider />

            {/* Reporting currency */}
            <View style={styles.prefBlock}>
              <View style={styles.prefHeaderRow}>
                <View style={styles.rowCopy}>
                  <Text variant="bodyMedium">Reporting currency</Text>
                  <Text variant="caption" tone="tertiary">
                    {hasTransactions
                      ? `Locked to ${snapshot.ledger.reportingCurrency} to protect historical FX snapshots`
                      : `Primary display currency (${snapshot.ledger.reportingCurrency})`}
                  </Text>
                </View>
                <View style={styles.currencyTag}>
                  <Text variant="caption" tone="accent">
                    {snapshot.ledger.reportingCurrency}
                  </Text>
                </View>
              </View>

              {!hasTransactions ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.chipRow}
                >
                  {REPORTING_CURRENCIES.map((code) => {
                    const selected = snapshot.ledger.reportingCurrency === code;
                    return (
                      <Pressable
                        key={code}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => handleSelectReportingCurrency(code)}
                        style={[styles.chip, selected ? styles.chipActive : undefined]}
                      >
                        <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                          {formatCurrencyHint(code)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>

            <Divider />

            {/* Privacy balance masking default */}
            <View style={styles.switchRow}>
              <View style={styles.rowLeft}>
                <View style={styles.neutralIconBox}>
                  <EyeOff color={colors.text.secondary} size={17} strokeWidth={1.8} />
                </View>
                <View style={styles.rowCopy}>
                  <Text variant="bodyMedium">Hide balances by default</Text>
                  <Text variant="caption" tone="tertiary">
                    Mask monetary figures automatically on app launch
                  </Text>
                </View>
              </View>
              <Switch
                accessibilityLabel="Hide balances by default"
                value={snapshot.preferences.privacyHideAmountsDefault}
                onValueChange={(next) => {
                  setPrivacyHideAmountsDefault(next);
                  setPrefsNotice(
                    next
                      ? 'Balances will start hidden on launch.'
                      : 'Balances will be visible on launch.',
                  );
                }}
                trackColor={{ false: colors.bg.surface3, true: colors.accent.subtle }}
                thumbColor={
                  snapshot.preferences.privacyHideAmountsDefault
                    ? colors.accent.primary
                    : colors.text.secondary
                }
              />
            </View>

            {prefsError ? (
              <Text variant="caption" tone="danger">
                {prefsError}
              </Text>
            ) : null}
            {prefsNotice ? (
              <Text variant="caption" tone="accent">
                {prefsNotice}
              </Text>
            ) : null}
          </Surface>
        </View>

        {/* Category Management */}
        <View style={styles.section}>
          <Text variant="sectionTitle" style={styles.sectionHeading}>
            Categories
          </Text>
          <Surface level="surface1" radius="md" padding={5} style={styles.card}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Manage categories"
              onPress={() => router.push('/categories')}
              style={({ pressed }) => [styles.navRow, pressed ? styles.rowPressed : undefined]}
            >
              <View style={styles.rowLeft}>
                <View style={styles.neutralIconBox}>
                  <FolderCog color={colors.accent.primary} size={18} strokeWidth={1.85} />
                </View>
                <View style={styles.rowCopy}>
                  <Text variant="bodyMedium">Manage categories</Text>
                  <Text variant="caption" tone="tertiary">
                    {expenseCatCount} expense · {incomeCatCount} income categories
                  </Text>
                </View>
              </View>
              <ChevronRight color={colors.text.tertiary} size={18} strokeWidth={1.8} />
            </Pressable>
          </Surface>
        </View>

        {/* Sample Data & Guarded Reset */}
        <View style={styles.section}>
          <Text variant="sectionTitle" style={styles.sectionHeading}>
            Data management
          </Text>
          <Surface level="surface1" radius="md" padding={5} style={styles.card}>
            {!snapshot.demoDataLoaded && !hasAnyUserData ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={loadDemoData}
                  style={({ pressed }) => [styles.navRow, pressed ? styles.rowPressed : undefined]}
                >
                  <View style={styles.rowLeft}>
                    <View style={styles.accentIconBox}>
                      <Sparkles color={colors.accent.primary} size={18} strokeWidth={1.85} />
                    </View>
                    <View style={styles.rowCopy}>
                      <Text variant="bodyMedium">Load sample data</Text>
                      <Text variant="caption" tone="tertiary">
                        Populate demo accounts, transactions, budgets, and goals locally
                      </Text>
                    </View>
                  </View>
                  <ChevronRight color={colors.text.tertiary} size={18} strokeWidth={1.8} />
                </Pressable>
                <Divider />
              </>
            ) : null}

            <View style={styles.prefBlock}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Reset local ledger"
                disabled={!hasAnyUserData}
                onPress={() => {
                  setShowResetPanel((prev) => !prev);
                  setResetError(null);
                  setResetSuccess(null);
                }}
                style={({ pressed }) => [
                  styles.navRow,
                  !hasAnyUserData ? styles.disabledRow : undefined,
                  pressed && hasAnyUserData ? styles.rowPressed : undefined,
                ]}
              >
                <View style={styles.rowLeft}>
                  <View style={styles.dangerIconBox}>
                    <RotateCcw color={colors.semantic.danger} size={17} strokeWidth={2} />
                  </View>
                  <View style={styles.rowCopy}>
                    <Text variant="bodyMedium" tone={hasAnyUserData ? 'danger' : 'tertiary'}>
                      Reset local ledger data
                    </Text>
                    <Text variant="caption" tone="tertiary">
                      {hasAnyUserData
                        ? 'Requires a verified encrypted safety backup before wiping'
                        : 'Ledger is already empty'}
                    </Text>
                  </View>
                </View>
                <ChevronRight color={colors.text.tertiary} size={18} strokeWidth={1.8} />
              </Pressable>

              {showResetPanel && hasAnyUserData ? (
                <Surface level="surface2" radius="sm" padding={4} style={styles.resetBox}>
                  <View style={styles.resetBannerRow}>
                    <ShieldAlert color={colors.semantic.warning} size={16} strokeWidth={2} />
                    <Text variant="caption" tone="warning" style={styles.resetBannerText}>
                      Destructive guard active: an encrypted safety backup is written and verified
                      before any data is cleared.
                    </Text>
                  </View>

                  <TextInput
                    value={resetPassphrase}
                    onChangeText={setResetPassphrase}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Safety backup passphrase (12+ chars)"
                    placeholderTextColor={colors.text.tertiary}
                    selectionColor={colors.accent.primary}
                    accessibilityLabel="Safety backup passphrase for reset"
                    style={styles.input}
                  />

                  <Text
                    variant="caption"
                    tone={
                      resetPassphrase.length === 0
                        ? 'tertiary'
                        : resetStrength.ok
                          ? 'accent'
                          : 'warning'
                    }
                  >
                    {resetStrength.message}
                  </Text>

                  {resetError ? (
                    <Text variant="caption" tone="danger">
                      {resetError}
                    </Text>
                  ) : null}

                  <View style={styles.resetActions}>
                    <Button
                      label={resetBusy ? 'Backing up & resetting...' : 'Back up & reset ledger'}
                      variant="primary"
                      disabled={resetBusy || !resetStrength.ok}
                      onPress={() => void handleExecuteGuardedReset()}
                    />
                    <Button
                      label="Cancel"
                      variant="secondary"
                      disabled={resetBusy}
                      onPress={() => {
                        setShowResetPanel(false);
                        setResetPassphrase('');
                        setResetError(null);
                      }}
                    />
                  </View>
                </Surface>
              ) : null}

              {resetSuccess ? (
                <View style={styles.successRow}>
                  <ShieldCheck color={colors.accent.primary} size={15} strokeWidth={2} />
                  <Text variant="caption" tone="accent" style={styles.resetBannerText}>
                    {resetSuccess}
                  </Text>
                </View>
              ) : null}
            </View>
          </Surface>
        </View>

        {/* Storage Footer */}
        <View style={styles.footerRow}>
          <Database color={colors.text.tertiary} size={14} strokeWidth={1.8} />
          <Text variant="caption" tone="tertiary">
            Offline-first encrypted SQLite · Schema v4 · Zero cloud upload
          </Text>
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
    summaryCard: {
      gap: spacing[4],
    },
    summaryTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
    },
    shieldBox: {
      width: 44,
      height: 44,
      borderRadius: radii.sm,
      backgroundColor: colors.accent.subtle,
      alignItems: 'center',
      justifyContent: 'center',
    },
    summaryCopy: {
      flex: 1,
      gap: 2,
    },
    statsGrid: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: spacing[2],
      paddingTop: spacing[1],
    },
    statCell: {
      flex: 1,
      backgroundColor: colors.bg.surface2,
      borderRadius: radii.sm,
      paddingVertical: spacing[3],
      alignItems: 'center',
      gap: 2,
    },
    section: {
      gap: spacing[2] + 2,
    },
    sectionHeading: {
      paddingHorizontal: spacing[1],
    },
    card: {
      gap: spacing[4],
    },
    navRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    disabledRow: {
      opacity: 0.45,
    },
    rowPressed: {
      opacity: 0.72,
    },
    rowLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[3],
      minWidth: 0,
    },
    rowCopy: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    accentIconBox: {
      width: 38,
      height: 38,
      borderRadius: radii.sm,
      backgroundColor: colors.accent.subtle,
      alignItems: 'center',
      justifyContent: 'center',
    },
    neutralIconBox: {
      width: 38,
      height: 38,
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dangerIconBox: {
      width: 38,
      height: 38,
      borderRadius: radii.sm,
      backgroundColor: colors.semantic.dangerSubtle,
      alignItems: 'center',
      justifyContent: 'center',
    },
    prefBlock: {
      gap: spacing[3],
    },
    themeChoices: {
      flexDirection: 'row',
      gap: spacing[2],
    },
    themeChoice: {
      minHeight: layout.minTouchTarget,
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
      borderRadius: radii.sm,
      backgroundColor: colors.bg.surface2,
      borderWidth: 1,
      borderColor: 'transparent',
    },
    themeChoiceActive: {
      backgroundColor: colors.accent.subtle,
      borderColor: colors.accent.primary,
    },
    prefHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    smallPill: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 2,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
    },
    currencyTag: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1] + 1,
      borderRadius: radii.sm,
      backgroundColor: colors.accent.subtle,
    },
    inlineEditRow: {
      gap: spacing[2] + 2,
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
    switchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing[3],
    },
    resetBox: {
      gap: spacing[3],
    },
    resetBannerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing[2],
    },
    resetBannerText: {
      flex: 1,
    },
    resetActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing[2],
    },
    successRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing[2],
      paddingTop: spacing[1],
    },
    footerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing[2],
      paddingVertical: spacing[2],
    },
    tabularText: {
      fontVariant: ['tabular-nums'],
    },
    avatarCircle: {
      width: 48,
      height: 48,
      borderRadius: radii.pill,
      backgroundColor: colors.accent.subtle,
      borderWidth: 1,
      borderColor: colors.accent.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    claimBanner: {
      gap: spacing[2],
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    deleteInput: {
      backgroundColor: colors.bg.canvas,
      color: colors.text.primary,
      borderRadius: radii.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2],
      fontSize: 14,
    },
  });
}
