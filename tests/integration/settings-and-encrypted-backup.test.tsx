import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

import { openLocalFinanceRuntime, type LocalFinanceRuntime } from '@/data/localRuntime';
import { FinanceProvider } from '@/features/finance/FinanceProvider';
import { BackupScreen } from '@/features/settings/BackupScreen';
import {
  applyValidatedBackupRestore,
  createLocalEncryptedBackup,
  decryptAndPreviewBackup,
  executeGuardedLocalReset,
  listSavedEncryptedBackups,
  readSavedBackupBytes,
  type BackupWorkflowDeps,
} from '@/features/settings/backupWorkflow';
import { CategoriesScreen } from '@/features/settings/CategoriesScreen';
import { SettingsScreen } from '@/features/settings/SettingsScreen';
import {
  BackupDecryptionError,
  BackupFormatError,
  MIN_SCRYPT_N,
  type AtomicFileSystemPort,
} from '@/services/backup';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
    back: mockBack,
    replace: mockReplace,
  }),
  useLocalSearchParams: () => ({}),
}));

jest.mock('react-native-safe-area-context', () => {
  const actual = jest.requireActual('react-native-safe-area-context');
  return {
    ...actual,
    SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

class NodeFsAtomicPort implements AtomicFileSystemPort {
  async ensureDirectory(dirPath: string): Promise<void> {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  async writeBytes(dirPath: string, fileName: string, bytes: Uint8Array): Promise<void> {
    fs.writeFileSync(path.join(dirPath, fileName), bytes);
  }

  async readBytes(dirPath: string, fileName: string): Promise<Uint8Array> {
    const buf = fs.readFileSync(path.join(dirPath, fileName));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async atomicReplace(
    dirPath: string,
    tempFileName: string,
    targetFileName: string,
  ): Promise<string> {
    const src = path.join(dirPath, tempFileName);
    const dest = path.join(dirPath, targetFileName);
    fs.renameSync(src, dest);
    return dest;
  }

  async deleteIfExists(dirPath: string, fileName: string): Promise<void> {
    const full = path.join(dirPath, fileName);
    if (fs.existsSync(full)) {
      fs.unlinkSync(full);
    }
  }

  async listFileNames(dirPath: string): Promise<readonly string[]> {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath);
  }
}

const FIXED_NOW_MS = Date.parse('2026-12-11T10:00:00.000Z');
const TEST_PASSPHRASE = 'Correct-Horse-Battery-99!';
const WRONG_PASSPHRASE = 'Wrong-Passphrase-Attempt-00!';

async function createTestEnv(): Promise<{
  runtime: LocalFinanceRuntime;
  backupDeps: BackupWorkflowDeps;
  backupDir: string;
  reopenRuntime: () => Promise<LocalFinanceRuntime>;
  cleanup: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-stage5-'));
  const backupDir = path.join(dir, 'pfos-backups');
  const keyRegistry = new Map<string, string>();
  const keyStore = new InMemorySecureKeyStore();
  const fileInspector = new FsDatabaseFileInspector(dir);
  const randomBytes = (n: number) => new Uint8Array(crypto.randomBytes(n));

  const openFn = () =>
    openLocalFinanceRuntime({
      driverFactory: (dbFileName) =>
        new NodeSqliteTestDriver(dbFileName, {
          baseDir: dir,
          simulateSqlCipher: true,
          keyRegistry,
        }),
      keyStore,
      fileInspector,
      randomBytes,
      requireSqlCipher: true,
      nowMs: () => FIXED_NOW_MS,
    });

  const runtime = await openFn();
  const backupDeps: BackupWorkflowDeps = {
    fsPort: new NodeFsAtomicPort(),
    backupDir,
    randomBytes,
    kdf: { algorithm: 'scrypt', N: MIN_SCRYPT_N, r: 8, p: 1 },
  };

  return {
    runtime,
    backupDeps,
    backupDir,
    reopenRuntime: openFn,
    cleanup: () => {
      try {
        runtime.close();
      } catch {
        // Ignore if already closed
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('M6 Stage 5 — Settings, Preferences, Custom Categories & Encrypted Backup/Restore', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockBack.mockClear();
    mockReplace.mockClear();
  });

  it('persists ledger name, privacy preference, reporting currency lock, and custom categories across restarts', async () => {
    const { runtime, reopenRuntime, cleanup } = await createTestEnv();
    try {
      // Before any transactions exist, reporting currency can be updated cleanly
      runtime.updateLedgerPreferences({ name: 'Family Vault', reportingCurrency: 'USD' });
      runtime.setPrivacyHideAmountsDefault(true);

      // Revert to PKR and add an account + custom category + transaction
      runtime.updateLedgerPreferences({ reportingCurrency: 'PKR' });
      const bank = runtime.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 50_000_00n,
      });
      const customCat = runtime.createCategory({
        name: 'Cloud Hosting',
        kind: 'expense',
        icon: 'laptop',
        color: 'chart.iris',
      });
      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: bank.id,
        categoryId: customCat.id,
        amountMinorPositive: 4_500_00n,
        localDate: '2026-12-11',
        description: 'Domain renewal',
      });

      // Reporting currency is now locked because historical FX transactions exist
      expect(() => runtime.updateLedgerPreferences({ reportingCurrency: 'USD' })).toThrow(
        /cannot be changed after transactions/i,
      );

      // Editing custom category preserves transaction reference
      const renamed = runtime.updateCategory(customCat.id, { name: 'Subscriptions' });
      expect(renamed.name).toBe('Subscriptions');

      runtime.close();

      // Reopen encrypted SQLite DB and verify persistence
      const reopened = await reopenRuntime();
      try {
        const snap = reopened.getSnapshot();
        expect(snap.ledger.name).toBe('Family Vault');
        expect(snap.ledger.reportingCurrency).toBe('PKR');
        expect(snap.preferences.privacyHideAmountsDefault).toBe(true);
        expect(snap.categoriesById.get(customCat.id)?.name).toBe('Subscriptions');
        expect(snap.thisMonthCashFlow.totalExpense.amountMinor).toBe(4_500_00n);
      } finally {
        reopened.close();
      }
    } finally {
      cleanup();
    }
  });

  it('creates an AES-256-GCM encrypted backup, rejects wrong passphrase/corruption, runs guarded reset, and atomically restores all balances & goals', async () => {
    const { runtime, backupDeps, backupDir, cleanup } = await createTestEnv();
    try {
      const beforeSnap = runtime.seedDemoData();
      runtime.setPrivacyHideAmountsDefault(true);
      const originalNetWorth = beforeSnap.netWorth.amountMinor;
      const originalTxCount = beforeSnap.transactions.length;
      const originalBudgetCount = beforeSnap.budgetItems.length;
      const originalGoalCount = beforeSnap.savingsGoals.length;
      const originalContribCount = beforeSnap.goalContributions.length;

      // 1. Create encrypted backup atomically via M4-A service
      const created = await createLocalEncryptedBackup(runtime, TEST_PASSPHRASE, backupDeps);
      expect(created.fileName).toMatch(/^pfos-backup-.*\.pfosbackup$/);
      expect(created.kdfAlgorithm).toBe('scrypt');
      expect(created.byteLength).toBeGreaterThan(200);

      // Verify zero temp files remain in backupDir
      const dirFiles = fs.readdirSync(backupDir);
      expect(dirFiles.some((f) => f.includes('.pfos-tmp-'))).toBe(false);
      expect(dirFiles).toContain(created.fileName);

      // Verify encrypted file does NOT leak plaintext account names or passphrase
      const rawBytes = await readSavedBackupBytes(created.fileName, backupDeps);
      const rawText = Buffer.from(rawBytes).toString('utf8');
      expect(rawText).not.toContain('Meezan Bank');
      expect(rawText).not.toContain('Emergency fund');
      expect(rawText).not.toContain(TEST_PASSPHRASE);

      // 2. Wrong passphrase rejected without mutating SQLite
      await expect(decryptAndPreviewBackup(rawBytes, WRONG_PASSPHRASE)).rejects.toThrow(
        BackupDecryptionError,
      );

      // 3. Tampered ciphertext rejected by AES-256-GCM tag + corrupted envelope rejected cleanly
      const envelopeJson = JSON.parse(Buffer.from(rawBytes).toString('utf8')) as {
        magic: string;
        header: string;
        ciphertext: string;
      };
      const firstChar = envelopeJson.ciphertext[0] === 'A' ? 'B' : 'A';
      const tamperedBytes = new TextEncoder().encode(
        JSON.stringify({
          ...envelopeJson,
          ciphertext: `${firstChar}${envelopeJson.ciphertext.slice(1)}`,
        }),
      );
      await expect(decryptAndPreviewBackup(tamperedBytes, TEST_PASSPHRASE)).rejects.toThrow(
        BackupDecryptionError,
      );
      await expect(
        decryptAndPreviewBackup(new TextEncoder().encode('not-a-backup'), TEST_PASSPHRASE),
      ).rejects.toThrow(BackupFormatError);

      // 4. Guarded reset blocked when user declines export consent
      const declined = await executeGuardedLocalReset({
        runtime,
        passphrase: TEST_PASSPHRASE,
        consentDecision: 'decline_export',
        deps: backupDeps,
      });
      expect(declined.executed).toBe(false);
      expect(runtime.getSnapshot().accounts.length).toBe(beforeSnap.accounts.length);

      // 5. Guarded reset succeeds ONLY after writing & verifying a safety backup
      const resetOutcome = await executeGuardedLocalReset({
        runtime,
        passphrase: TEST_PASSPHRASE,
        consentDecision: 'export_and_proceed',
        deps: backupDeps,
      });
      expect(resetOutcome.executed).toBe(true);
      expect(runtime.getSnapshot().accounts).toHaveLength(1);
      expect(runtime.getSnapshot().accounts[0]?.account.name).toBe('Cash Wallet');
      expect(runtime.getSnapshot().accounts[0]?.balance.totalBalance.amountMinor).toBe(0n);
      expect(runtime.getSnapshot().transactions).toHaveLength(0);
      expect(runtime.getSnapshot().savingsGoals).toHaveLength(0);
      expect(runtime.outboxRepo.countPending()).toBe(0);
      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(0n);

      // Both original backup and pre-reset safety backup appear in saved backups list
      const savedList = await listSavedEncryptedBackups(backupDeps);
      expect(savedList.length).toBeGreaterThanOrEqual(2);
      expect(savedList.every((i) => i.validHeader)).toBe(true);

      // 6. Decrypt & atomically restore original backup -> all balances, budgets & goals return identically!
      const preview = await decryptAndPreviewBackup(rawBytes, TEST_PASSPHRASE);
      expect(preview.accountCount).toBe(beforeSnap.accounts.length);
      expect(preview.transactionCount).toBe(originalTxCount);
      expect(preview.goalCount).toBe(originalGoalCount);

      const counts = applyValidatedBackupRestore(runtime, preview.snapshot);
      expect(counts.accountCount).toBe(beforeSnap.accounts.length);
      expect(counts.budgetItemCount).toBe(originalBudgetCount);
      expect(counts.contributionCount).toBe(originalContribCount);

      const restoredSnap = runtime.getSnapshot();
      expect(restoredSnap.netWorth.amountMinor).toBe(originalNetWorth);
      expect(restoredSnap.transactions).toHaveLength(originalTxCount);
      expect(restoredSnap.budgetItems).toHaveLength(originalBudgetCount);
      expect(restoredSnap.savingsGoals).toHaveLength(originalGoalCount);
      expect(restoredSnap.goalContributions).toHaveLength(originalContribCount);
      expect(restoredSnap.preferences.privacyHideAmountsDefault).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('supports UI backup creation, wrong-passphrase error feedback, and confirmed restore on BackupScreen', async () => {
    const { runtime, backupDeps, cleanup } = await createTestEnv();
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_title, _msg, buttons) => {
      const confirmBtn = buttons?.find((b) => b.style === 'destructive');
      confirmBtn?.onPress?.();
    });

    try {
      runtime.seedDemoData();
      const originalNetWorth = runtime.getSnapshot().netWorth.amountMinor;

      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime} backupDeps={backupDeps}>
          <BackupScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByLabelText('Backup passphrase')).toBeTruthy();
      });

      // Create backup via UI
      await fireEvent.changeText(screen.getByLabelText('Backup passphrase'), TEST_PASSPHRASE);
      await fireEvent.changeText(
        screen.getByLabelText('Confirm backup passphrase'),
        TEST_PASSPHRASE,
      );
      await fireEvent.press(screen.getAllByText('Create encrypted backup')[1]!);

      await waitFor(() => {
        expect(screen.getByText('Encrypted backup verified')).toBeTruthy();
      });

      // Wipe ledger data underneath to verify restore recovers it through UI
      runtime.wipeLocalLedgerData();
      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(0n);

      // Select saved backup & attempt wrong passphrase first
      const restoreButtons = screen.getAllByText('Restore');
      await fireEvent.press(restoreButtons[0]!);

      await waitFor(() => {
        expect(screen.getByLabelText('Restore backup passphrase')).toBeTruthy();
      });

      await fireEvent.changeText(
        screen.getByLabelText('Restore backup passphrase'),
        WRONG_PASSPHRASE,
      );
      await fireEvent.press(screen.getByText('Verify backup'));

      await waitFor(() => {
        expect(screen.getByText(/Incorrect passphrase or corrupted backup file/i)).toBeTruthy();
      });

      // Now enter correct passphrase -> preview -> overwrite & restore
      await fireEvent.changeText(
        screen.getByLabelText('Restore backup passphrase'),
        TEST_PASSPHRASE,
      );
      await fireEvent.press(screen.getByText('Verify backup'));

      await waitFor(() => {
        expect(screen.getByText(/Integrity verified/i)).toBeTruthy();
      });

      await fireEvent.press(screen.getByText('Overwrite & restore ledger'));

      await waitFor(() => {
        expect(screen.getByText(/Restored "Personal"/i)).toBeTruthy();
      });

      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(originalNetWorth);
    } finally {
      alertSpy.mockRestore();
      cleanup();
    }
  });

  it('renders SettingsScreen and CategoriesScreen with live SQLite category creation', async () => {
    const { runtime, backupDeps, cleanup } = await createTestEnv();
    try {
      const settingsScreen = await render(
        <FinanceProvider runtimeFactory={async () => runtime} backupDeps={backupDeps}>
          <SettingsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(settingsScreen.getByText('Encrypted backup & restore')).toBeTruthy();
        expect(settingsScreen.getByText('Hide balances by default')).toBeTruthy();
      });

      await fireEvent.press(settingsScreen.getByLabelText('Open encrypted backup and restore'));
      expect(mockPush).toHaveBeenCalledWith('/backup');
    } finally {
      cleanup();
    }

    const env2 = await createTestEnv();
    try {
      const catScreen = await render(
        <FinanceProvider runtimeFactory={async () => env2.runtime} backupDeps={env2.backupDeps}>
          <CategoriesScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(catScreen.getByText('Groceries')).toBeTruthy();
      });

      await fireEvent.press(catScreen.getByLabelText('Add custom category'));
      await fireEvent.changeText(catScreen.getByLabelText('Category name'), 'Gym & Fitness');
      await fireEvent.press(catScreen.getByText('Save category'));

      await waitFor(() => {
        expect(catScreen.getByText('Gym & Fitness')).toBeTruthy();
      });
    } finally {
      env2.cleanup();
    }
  });
});
