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
  openLocalFinanceRuntime,
  type AccountKind,
  type LedgerSnapshot,
  type LocalFinanceRuntime,
} from '@/data/localRuntime';
import type {
  AccountRecord,
  StoredTransaction,
  TransactionRevisionRecord,
  UpdateAccountPatch,
} from '@/data/repositories';
import { logger } from '@/lib/logger';
import {
  ExpoDatabaseFileInspector,
  expoRandomBytes,
  ExpoSecureKeyStore,
} from '@/services/security';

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
}

const FinanceContext = createContext<FinanceContextValue | null>(null);

export interface FinanceProviderProps {
  readonly children: ReactNode;
  /** Optional custom runtime factory for deterministic automated tests. */
  readonly runtimeFactory?: () => Promise<LocalFinanceRuntime>;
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

export function FinanceProvider({ children, runtimeFactory }: FinanceProviderProps) {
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
        setSnapshot(runtime.getSnapshot());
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
      const deleted = rt.deleteTransaction(transactionId);
      setSnapshot(rt.getSnapshot());
      return deleted;
    },
    [requireRuntime],
  );

  const getTransactionRevisions = useCallback(
    (transactionId: Uuid): TransactionRevisionRecord[] => {
      const rt = requireRuntime();
      return rt.getRevisions(transactionId);
    },
    [requireRuntime],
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
