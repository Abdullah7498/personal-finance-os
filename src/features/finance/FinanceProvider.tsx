/**
 * React state provider bridging the local encrypted SQLite runtime (`LocalFinanceRuntime`)
 * to all Expo Router screens (ADR-0004: features -> data/services, zero direct expo-sqlite in UI).
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createExpoSqliteDriver } from '@/data/db/expoDriver';
import {
  deriveSnapshotBudgetSummary,
  openLocalFinanceRuntime,
  type AccountKind,
  type LedgerSnapshot,
  type LocalFinanceRuntime,
} from '@/data/localRuntime';
import type {
  AccountRecord,
  BudgetItemRecord,
  BudgetRecord,
  CategoryRecord,
  GoalContributionRecord,
  LedgerRecord,
  ReceiptRecord,
  SavingsGoalRecord,
  StoredTransaction,
  TransactionRevisionRecord,
  UpdateAccountPatch,
  UpdateSavingsGoalPatch,
} from '@/data/repositories';
import type { BackupRestoreCounts } from '@/data/backupBridge';
import {
  captureAndScanReceipt as runCaptureAndScanReceipt,
  checkReceiptFilePresent,
  cleanupReceiptFiles,
  discardStagedReceiptFile,
  type CaptureAndScanResult,
  type ReceiptWorkflowDeps,
  type StagedReceipt,
} from '@/features/receipts/receiptWorkflow';
import {
  applyValidatedBackupRestore,
  createLocalEncryptedBackup,
  decryptAndPreviewBackup,
  executeGuardedLocalReset,
  exportEncryptedCopyToFolder,
  listSavedEncryptedBackups,
  readSavedBackupBytes,
  type BackupWorkflowDeps,
  type CreatedBackupSummary,
  type DecryptedBackupPreview,
  type SavedBackupListItem,
} from '@/features/settings/backupWorkflow';
import { logger } from '@/lib/logger';
import type {
  BackupSnapshotV1,
  DestructiveGateResult,
  ExportConsentDecision,
} from '@/services/backup';
import {
  ExpoDatabaseFileInspector,
  expoRandomBytes,
  ExpoSecureKeyStore,
} from '@/services/security';
import {
  buildWidgetDisplaySnapshot,
  defaultWidgetBridge,
  type WidgetBridge,
} from '@/services/widgets';

export interface CreateAccountParams {
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: CurrencyCode;
  readonly institution?: string | null;
  readonly includeInNetWorth?: boolean;
  readonly creditLimitMinor?: bigint | null;
  readonly billingCycleDay?: number | null;
  readonly paymentDueDay?: number | null;
  readonly notes?: string | null;
  readonly openingBalanceMinor?: bigint;
  readonly fxRateToReporting?: string;
}

export interface CreateCategorizedTxParams {
  readonly type: 'expense' | 'income' | 'refund';
  readonly accountId: Uuid;
  readonly categoryId: Uuid;
  readonly amountMinorPositive: bigint;
  readonly localDate: string;
  readonly description?: string | null;
  readonly notes?: string | null;
  readonly source?: 'manual' | 'receipt';
  readonly fxRateToReporting?: string;
}

export interface CreateTransferTxParams {
  readonly fromAccountId: Uuid;
  readonly toAccountId: Uuid;
  readonly outAmountMinorPositive: bigint;
  readonly inAmountMinorPositive?: bigint;
  readonly localDate: string;
  readonly description?: string | null;
  readonly notes?: string | null;
  readonly outFxRateToReporting?: string;
}

export interface UpdateTxPatchParams {
  readonly description?: string | null;
  readonly notes?: string | null;
  readonly localDate?: string;
  readonly categoryId?: Uuid;
  readonly amountMinorPositive?: bigint;
}

export interface CreateSavingsGoalParams {
  readonly name: string;
  readonly targetAmountMinor: bigint;
  readonly currency?: CurrencyCode;
  readonly targetDate?: string | null;
  readonly startingAmountMinor?: bigint;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly notes?: string | null;
}

export interface AddGoalContributionParams {
  readonly goalId: Uuid;
  readonly amountMinor: bigint;
  readonly contributedOn?: string;
  readonly note?: string | null;
}

export interface FinanceContextValue {
  readonly status: 'loading' | 'ready' | 'error';
  readonly errorMessage: string | null;
  readonly snapshot: LedgerSnapshot | null;
  readonly privacyHidden: boolean;
  readonly togglePrivacy: () => void;
  readonly refresh: () => void;
  readonly retryOpen: () => void;
  readonly loadDemoData: () => void;
  readonly createAccount: (params: CreateAccountParams) => AccountRecord;
  readonly updateAccount: (accountId: Uuid, patch: UpdateAccountPatch) => AccountRecord;
  readonly archiveAccount: (accountId: Uuid) => AccountRecord;
  readonly unarchiveAccount: (accountId: Uuid) => AccountRecord;
  readonly createCategorizedTransaction: (params: CreateCategorizedTxParams) => StoredTransaction;
  readonly createTransfer: (params: CreateTransferTxParams) => StoredTransaction;
  readonly updateTransaction: (
    transactionId: Uuid,
    patch: UpdateTxPatchParams,
  ) => StoredTransaction;
  readonly voidTransaction: (transactionId: Uuid) => StoredTransaction;
  readonly unvoidTransaction: (transactionId: Uuid) => StoredTransaction;
  readonly deleteTransaction: (transactionId: Uuid) => StoredTransaction;
  readonly getTransactionRevisions: (transactionId: Uuid) => TransactionRevisionRecord[];
  readonly captureAndScanReceipt: (
    mode: 'camera' | 'library',
    defaultCurrency: CurrencyCode,
  ) => Promise<CaptureAndScanResult>;
  readonly discardStagedReceipt: (localUri: string) => Promise<void>;
  readonly attachReceiptToTransaction: (
    transactionId: Uuid,
    staged: StagedReceipt,
  ) => Promise<ReceiptRecord>;
  readonly removeReceipt: (receiptId: Uuid) => Promise<void>;
  readonly verifyReceiptFileExists: (localUri: string | null) => Promise<boolean>;
  readonly setMonthlyOverallBudget: (overallLimitMinor: bigint | null) => BudgetRecord;
  readonly upsertCategoryBudget: (categoryId: Uuid, amountMinor: bigint) => BudgetItemRecord;
  readonly removeCategoryBudget: (budgetItemId: Uuid) => void;
  readonly createSavingsGoal: (params: CreateSavingsGoalParams) => SavingsGoalRecord;
  readonly updateSavingsGoal: (goalId: Uuid, patch: UpdateSavingsGoalPatch) => SavingsGoalRecord;
  readonly deleteSavingsGoal: (goalId: Uuid) => void;
  readonly addGoalContribution: (params: AddGoalContributionParams) => GoalContributionRecord;
  readonly deleteGoalContribution: (contributionId: Uuid) => void;
  readonly updateLedgerPreferences: (patch: {
    readonly name?: string;
    readonly reportingCurrency?: CurrencyCode;
    readonly monthStartDay?: number;
  }) => LedgerRecord;
  readonly setPrivacyHideAmountsDefault: (hideByDefault: boolean) => void;
  readonly createCategory: (params: {
    readonly name: string;
    readonly kind: 'income' | 'expense';
    readonly icon?: string | null;
    readonly color?: string | null;
  }) => CategoryRecord;
  readonly updateCategory: (
    categoryId: Uuid,
    patch: {
      readonly name?: string;
      readonly icon?: string | null;
      readonly color?: string | null;
    },
  ) => CategoryRecord;
  readonly createEncryptedBackup: (passphrase: string) => Promise<CreatedBackupSummary>;
  readonly listEncryptedBackups: () => Promise<SavedBackupListItem[]>;
  readonly readEncryptedBackupBytes: (fileName: string) => Promise<Uint8Array>;
  readonly exportEncryptedBackupCopy: (
    fileName: string,
  ) => Promise<{ readonly exportedUri: string } | null>;
  readonly previewEncryptedBackup: (
    bytes: Uint8Array,
    passphrase: string,
  ) => Promise<DecryptedBackupPreview>;
  readonly restoreEncryptedBackup: (snapshot: BackupSnapshotV1) => BackupRestoreCounts;
  readonly resetLocalLedgerWithSafetyBackup: (
    passphrase: string,
    consentDecision: ExportConsentDecision,
  ) => Promise<DestructiveGateResult<{ readonly safetyBackupFileName: string }>>;
}

const FinanceContext = createContext<FinanceContextValue | null>(null);

export interface FinanceProviderProps {
  readonly children: ReactNode;
  /** Optional custom runtime factory for deterministic automated tests. */
  readonly runtimeFactory?: () => Promise<LocalFinanceRuntime>;
  /** Optional custom backup storage/KDF dependencies for automated tests. */
  readonly backupDeps?: BackupWorkflowDeps;
  /** Optional custom receipt picker/storage/OCR dependencies for automated tests. */
  readonly receiptDeps?: ReceiptWorkflowDeps;
  /** Optional custom Home-Screen Widget bridge for automated tests. */
  readonly widgetBridge?: WidgetBridge;
}

async function defaultOpenRuntime(): Promise<LocalFinanceRuntime> {
  return openLocalFinanceRuntime({
    driverFactory: createExpoSqliteDriver,
    keyStore: new ExpoSecureKeyStore(),
    fileInspector: new ExpoDatabaseFileInspector(),
    randomBytes: expoRandomBytes,
    requireSqlCipher: true,
  });
}

export function FinanceProvider({
  children,
  runtimeFactory,
  backupDeps,
  receiptDeps,
  widgetBridge,
}: FinanceProviderProps) {
  const runtimeRef = useRef<LocalFinanceRuntime | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<LedgerSnapshot | null>(null);
  const [privacyHidden, setPrivacyHidden] = useState(false);
  const [bootAttempt, setBootAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;

    async function boot() {
      setStatus('loading');
      setErrorMessage(null);
      try {
        const openFn = runtimeFactory ?? defaultOpenRuntime;
        const runtime = await openFn();
        if (cancelled) {
          runtime.close();
          return;
        }
        runtimeRef.current = runtime;
        const initialSnap = runtime.getSnapshot();
        setSnapshot(initialSnap);
        setPrivacyHidden(initialSnap.preferences.privacyHideAmountsDefault);
        setStatus('ready');
      } catch (err) {
        if (cancelled) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to unlock the encrypted local ledger on this device.';
        logger.error('finance.provider', 'runtime_open_failed', { message });
        setErrorMessage(message);
        setStatus('error');
      }
    }

    void boot();

    return () => {
      cancelled = true;
      if (runtimeRef.current) {
        try {
          runtimeRef.current.close();
        } catch {
          // Best-effort close on unmount
        }
        runtimeRef.current = null;
      }
    };
  }, [runtimeFactory, bootAttempt]);

  // Push minimal, privacy-aware display snapshot to Home-Screen Widgets on every state/privacy update
  useEffect(() => {
    if (!snapshot) {
      return;
    }
    const activeBridge = widgetBridge ?? defaultWidgetBridge;
    const budgetSummary = snapshot.monthlyBudget
      ? deriveSnapshotBudgetSummary(snapshot, snapshot.currentMonthKey)
      : null;
    const widgetPayload = buildWidgetDisplaySnapshot({
      ledgerName: snapshot.ledger.name,
      currentMonthKey: snapshot.currentMonthKey,
      netWorth: snapshot.netWorth,
      monthMoneyIn: snapshot.thisMonthCashFlow.totalIncome,
      monthMoneyOut: snapshot.thisMonthCashFlow.totalExpense,
      budgetSummary,
      privacyHidden,
      isEmpty: snapshot.accounts.length === 0 && snapshot.transactions.length === 0,
    });
    void activeBridge.pushSnapshot(widgetPayload);
  }, [snapshot, privacyHidden, widgetBridge]);

  const requireRuntime = useCallback((): LocalFinanceRuntime => {
    if (!runtimeRef.current) {
      throw new Error('Local ledger database is not ready.');
    }
    return runtimeRef.current;
  }, []);

  const refresh = useCallback(() => {
    if (runtimeRef.current) {
      setSnapshot(runtimeRef.current.getSnapshot());
    }
  }, []);

  const retryOpen = useCallback(() => {
    setBootAttempt((n) => n + 1);
  }, []);

  const togglePrivacy = useCallback(() => {
    setPrivacyHidden((prev) => !prev);
  }, []);

  const loadDemoData = useCallback(() => {
    const rt = requireRuntime();
    const next = rt.seedDemoData();
    setSnapshot(next);
  }, [requireRuntime]);

  const createAccount = useCallback(
    (params: CreateAccountParams): AccountRecord => {
      const rt = requireRuntime();
      const created = rt.createAccountWithOpeningBalance(params);
      setSnapshot(rt.getSnapshot());
      return created;
    },
    [requireRuntime],
  );

  const updateAccount = useCallback(
    (accountId: Uuid, patch: UpdateAccountPatch): AccountRecord => {
      const rt = requireRuntime();
      const updated = rt.updateAccount(accountId, patch);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const archiveAccount = useCallback(
    (accountId: Uuid): AccountRecord => {
      const rt = requireRuntime();
      const updated = rt.archiveAccount(accountId);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const unarchiveAccount = useCallback(
    (accountId: Uuid): AccountRecord => {
      const rt = requireRuntime();
      const updated = rt.unarchiveAccount(accountId);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const createCategorizedTransaction = useCallback(
    (params: CreateCategorizedTxParams): StoredTransaction => {
      const rt = requireRuntime();
      const created = rt.createCategorizedTransaction(params);
      setSnapshot(rt.getSnapshot());
      return created;
    },
    [requireRuntime],
  );

  const createTransfer = useCallback(
    (params: CreateTransferTxParams): StoredTransaction => {
      const rt = requireRuntime();
      const created = rt.createTransfer(params);
      setSnapshot(rt.getSnapshot());
      return created;
    },
    [requireRuntime],
  );

  const updateTransaction = useCallback(
    (transactionId: Uuid, patch: UpdateTxPatchParams): StoredTransaction => {
      const rt = requireRuntime();
      const updated = rt.updateTransactionDetails(transactionId, patch);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const voidTransaction = useCallback(
    (transactionId: Uuid): StoredTransaction => {
      const rt = requireRuntime();
      const updated = rt.voidTransaction(transactionId);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const unvoidTransaction = useCallback(
    (transactionId: Uuid): StoredTransaction => {
      const rt = requireRuntime();
      const updated = rt.unvoidTransaction(transactionId);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const deleteTransaction = useCallback(
    (transactionId: Uuid): StoredTransaction => {
      const rt = requireRuntime();
      const urisToClean = rt.detachReceiptsForTransaction(transactionId);
      const deleted = rt.deleteTransaction(transactionId);
      if (urisToClean.length > 0) {
        void cleanupReceiptFiles(urisToClean, receiptDeps);
      }
      setSnapshot(rt.getSnapshot());
      return deleted;
    },
    [requireRuntime, receiptDeps],
  );

  const getTransactionRevisions = useCallback(
    (transactionId: Uuid): TransactionRevisionRecord[] => {
      const rt = requireRuntime();
      return rt.getRevisions(transactionId);
    },
    [requireRuntime],
  );

  const captureAndScanReceipt = useCallback(
    async (
      mode: 'camera' | 'library',
      defaultCurrency: CurrencyCode,
    ): Promise<CaptureAndScanResult> => {
      const rt = requireRuntime();
      return runCaptureAndScanReceipt({
        mode,
        defaultCurrency,
        nextReceiptId: () => rt.ctx.nextUuid(),
        deps: receiptDeps,
      });
    },
    [requireRuntime, receiptDeps],
  );

  const discardStagedReceipt = useCallback(
    async (localUri: string): Promise<void> => {
      await discardStagedReceiptFile(localUri, receiptDeps);
    },
    [receiptDeps],
  );

  const attachReceiptToTransaction = useCallback(
    async (transactionId: Uuid, staged: StagedReceipt): Promise<ReceiptRecord> => {
      const rt = requireRuntime();
      const { receipt, replacedLocalUris } = rt.attachReceiptToTransaction({
        id: staged.receiptId,
        transactionId,
        contentHash: staged.contentHash,
        mime: staged.mime,
        byteSize: staged.byteSize,
        width: staged.width,
        height: staged.height,
        ocrEngine: staged.ocrEngine,
        ocrStatus: staged.ocrStatus,
        ocrText: staged.ocrText,
        parsedJson: staged.parsedJson,
        parseVersion: staged.parseVersion,
        localUri: staged.localUri,
        localPresent: true,
      });
      if (replacedLocalUris.length > 0) {
        await cleanupReceiptFiles(replacedLocalUris, receiptDeps);
      }
      setSnapshot(rt.getSnapshot());
      return receipt;
    },
    [requireRuntime, receiptDeps],
  );

  const removeReceipt = useCallback(
    async (receiptId: Uuid): Promise<void> => {
      const rt = requireRuntime();
      const { removedLocalUri } = rt.removeReceipt(receiptId);
      if (removedLocalUri) {
        await cleanupReceiptFiles([removedLocalUri], receiptDeps);
      }
      setSnapshot(rt.getSnapshot());
    },
    [requireRuntime, receiptDeps],
  );

  const verifyReceiptFileExists = useCallback(
    async (localUri: string | null): Promise<boolean> =>
      checkReceiptFilePresent(localUri, receiptDeps),
    [receiptDeps],
  );

  const setMonthlyOverallBudget = useCallback(
    (overallLimitMinor: bigint | null): BudgetRecord => {
      const rt = requireRuntime();
      const updated = rt.setMonthlyOverallBudget(overallLimitMinor);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const upsertCategoryBudget = useCallback(
    (categoryId: Uuid, amountMinor: bigint): BudgetItemRecord => {
      const rt = requireRuntime();
      const saved = rt.upsertCategoryBudget(categoryId, amountMinor);
      setSnapshot(rt.getSnapshot());
      return saved;
    },
    [requireRuntime],
  );

  const removeCategoryBudget = useCallback(
    (budgetItemId: Uuid): void => {
      const rt = requireRuntime();
      rt.removeCategoryBudget(budgetItemId);
      setSnapshot(rt.getSnapshot());
    },
    [requireRuntime],
  );

  const createSavingsGoal = useCallback(
    (params: CreateSavingsGoalParams): SavingsGoalRecord => {
      const rt = requireRuntime();
      const created = rt.createSavingsGoal(params);
      setSnapshot(rt.getSnapshot());
      return created;
    },
    [requireRuntime],
  );

  const updateSavingsGoal = useCallback(
    (goalId: Uuid, patch: UpdateSavingsGoalPatch): SavingsGoalRecord => {
      const rt = requireRuntime();
      const updated = rt.updateSavingsGoal(goalId, patch);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const deleteSavingsGoal = useCallback(
    (goalId: Uuid): void => {
      const rt = requireRuntime();
      rt.deleteSavingsGoal(goalId);
      setSnapshot(rt.getSnapshot());
    },
    [requireRuntime],
  );

  const addGoalContribution = useCallback(
    (params: AddGoalContributionParams): GoalContributionRecord => {
      const rt = requireRuntime();
      const created = rt.addGoalContribution(params);
      setSnapshot(rt.getSnapshot());
      return created;
    },
    [requireRuntime],
  );

  const deleteGoalContribution = useCallback(
    (contributionId: Uuid): void => {
      const rt = requireRuntime();
      rt.deleteGoalContribution(contributionId);
      setSnapshot(rt.getSnapshot());
    },
    [requireRuntime],
  );

  const updateLedgerPreferences = useCallback(
    (patch: {
      readonly name?: string;
      readonly reportingCurrency?: CurrencyCode;
      readonly monthStartDay?: number;
    }): LedgerRecord => {
      const rt = requireRuntime();
      const updated = rt.updateLedgerPreferences(patch);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const setPrivacyHideAmountsDefault = useCallback(
    (hideByDefault: boolean): void => {
      const rt = requireRuntime();
      rt.setPrivacyHideAmountsDefault(hideByDefault);
      setPrivacyHidden(hideByDefault);
      setSnapshot(rt.getSnapshot());
    },
    [requireRuntime],
  );

  const createCategory = useCallback(
    (params: {
      readonly name: string;
      readonly kind: 'income' | 'expense';
      readonly icon?: string | null;
      readonly color?: string | null;
    }): CategoryRecord => {
      const rt = requireRuntime();
      const created = rt.createCategory(params);
      setSnapshot(rt.getSnapshot());
      return created;
    },
    [requireRuntime],
  );

  const updateCategory = useCallback(
    (
      categoryId: Uuid,
      patch: {
        readonly name?: string;
        readonly icon?: string | null;
        readonly color?: string | null;
      },
    ): CategoryRecord => {
      const rt = requireRuntime();
      const updated = rt.updateCategory(categoryId, patch);
      setSnapshot(rt.getSnapshot());
      return updated;
    },
    [requireRuntime],
  );

  const createEncryptedBackup = useCallback(
    async (passphrase: string): Promise<CreatedBackupSummary> => {
      const rt = requireRuntime();
      const summary = await createLocalEncryptedBackup(rt, passphrase, backupDeps);
      setSnapshot(rt.getSnapshot());
      return summary;
    },
    [requireRuntime, backupDeps],
  );

  const listEncryptedBackups = useCallback(
    async (): Promise<SavedBackupListItem[]> => listSavedEncryptedBackups(backupDeps),
    [backupDeps],
  );

  const readEncryptedBackupBytes = useCallback(
    async (fileName: string): Promise<Uint8Array> => readSavedBackupBytes(fileName, backupDeps),
    [backupDeps],
  );

  const exportEncryptedBackupCopy = useCallback(
    async (fileName: string): Promise<{ readonly exportedUri: string } | null> =>
      exportEncryptedCopyToFolder(fileName, backupDeps),
    [backupDeps],
  );

  const previewEncryptedBackup = useCallback(
    async (bytes: Uint8Array, passphrase: string): Promise<DecryptedBackupPreview> =>
      decryptAndPreviewBackup(bytes, passphrase),
    [],
  );

  const restoreEncryptedBackup = useCallback(
    (validatedSnapshot: BackupSnapshotV1): BackupRestoreCounts => {
      const rt = requireRuntime();
      const counts = applyValidatedBackupRestore(rt, validatedSnapshot);
      const nextSnap = rt.getSnapshot();
      setSnapshot(nextSnap);
      setPrivacyHidden(nextSnap.preferences.privacyHideAmountsDefault);
      return counts;
    },
    [requireRuntime],
  );

  const resetLocalLedgerWithSafetyBackup = useCallback(
    async (
      passphrase: string,
      consentDecision: ExportConsentDecision,
    ): Promise<DestructiveGateResult<{ readonly safetyBackupFileName: string }>> => {
      const rt = requireRuntime();
      const receiptUrisBeforeReset = rt.listLocalReceiptUris();
      const outcome = await executeGuardedLocalReset({
        runtime: rt,
        passphrase,
        consentDecision,
        deps: backupDeps,
      });
      if (outcome.executed) {
        if (receiptUrisBeforeReset.length > 0) {
          await cleanupReceiptFiles(receiptUrisBeforeReset, receiptDeps);
        }
        const activeBridge = widgetBridge ?? defaultWidgetBridge;
        await activeBridge.clearSnapshot();
      }
      const nextSnap = rt.getSnapshot();
      setSnapshot(nextSnap);
      setPrivacyHidden(nextSnap.preferences.privacyHideAmountsDefault);
      return outcome;
    },
    [requireRuntime, backupDeps, receiptDeps, widgetBridge],
  );

  const value = useMemo<FinanceContextValue>(
    () => ({
      status,
      errorMessage,
      snapshot,
      privacyHidden,
      togglePrivacy,
      refresh,
      retryOpen,
      loadDemoData,
      createAccount,
      updateAccount,
      archiveAccount,
      unarchiveAccount,
      createCategorizedTransaction,
      createTransfer,
      updateTransaction,
      voidTransaction,
      unvoidTransaction,
      deleteTransaction,
      getTransactionRevisions,
      captureAndScanReceipt,
      discardStagedReceipt,
      attachReceiptToTransaction,
      removeReceipt,
      verifyReceiptFileExists,
      setMonthlyOverallBudget,
      upsertCategoryBudget,
      removeCategoryBudget,
      createSavingsGoal,
      updateSavingsGoal,
      deleteSavingsGoal,
      addGoalContribution,
      deleteGoalContribution,
      updateLedgerPreferences,
      setPrivacyHideAmountsDefault,
      createCategory,
      updateCategory,
      createEncryptedBackup,
      listEncryptedBackups,
      readEncryptedBackupBytes,
      exportEncryptedBackupCopy,
      previewEncryptedBackup,
      restoreEncryptedBackup,
      resetLocalLedgerWithSafetyBackup,
    }),
    [
      status,
      errorMessage,
      snapshot,
      privacyHidden,
      togglePrivacy,
      refresh,
      retryOpen,
      loadDemoData,
      createAccount,
      updateAccount,
      archiveAccount,
      unarchiveAccount,
      createCategorizedTransaction,
      createTransfer,
      updateTransaction,
      voidTransaction,
      unvoidTransaction,
      deleteTransaction,
      getTransactionRevisions,
      captureAndScanReceipt,
      discardStagedReceipt,
      attachReceiptToTransaction,
      removeReceipt,
      verifyReceiptFileExists,
      setMonthlyOverallBudget,
      upsertCategoryBudget,
      removeCategoryBudget,
      createSavingsGoal,
      updateSavingsGoal,
      deleteSavingsGoal,
      addGoalContribution,
      deleteGoalContribution,
      updateLedgerPreferences,
      setPrivacyHideAmountsDefault,
      createCategory,
      updateCategory,
      createEncryptedBackup,
      listEncryptedBackups,
      readEncryptedBackupBytes,
      exportEncryptedBackupCopy,
      previewEncryptedBackup,
      restoreEncryptedBackup,
      resetLocalLedgerWithSafetyBackup,
    ],
  );

  return <FinanceContext.Provider value={value}>{children}</FinanceContext.Provider>;
}

export function useFinance(): FinanceContextValue {
  const ctx = useContext(FinanceContext);
  if (!ctx) {
    throw new Error('useFinance must be called within a FinanceProvider.');
  }
  return ctx;
}
