import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { openLocalFinanceRuntime, type LocalFinanceRuntime } from '@/data/localRuntime';
import {
  FinanceProvider,
  useFinance,
  type FinanceContextValue,
} from '@/features/finance/FinanceProvider';
import type { BackupWorkflowDeps } from '@/features/settings/backupWorkflow';
import type { AtomicFileSystemPort } from '@/services/backup';
import {
  WIDGET_PRIVACY_MASK,
  type WidgetBridge,
  type WidgetDisplaySnapshot,
} from '@/services/widgets';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

class MemoryBackupFs implements AtomicFileSystemPort {
  private readonly files = new Map<string, Uint8Array>();
  async ensureDirectory(): Promise<void> {}
  async listFileNames(): Promise<string[]> {
    return [...this.files.keys()];
  }
  async writeBytes(_dir: string, fileName: string, bytes: Uint8Array): Promise<void> {
    this.files.set(fileName, new Uint8Array(bytes));
  }
  async readBytes(_dir: string, fileName: string): Promise<Uint8Array> {
    const found = this.files.get(fileName);
    if (!found) throw new Error(`Missing ${fileName}`);
    return new Uint8Array(found);
  }
  async atomicReplace(dir: string, fromName: string, toName: string): Promise<string> {
    const found = this.files.get(fromName);
    if (!found) throw new Error(`Missing ${fromName}`);
    this.files.delete(fromName);
    this.files.set(toName, found);
    return `${dir}/${toName}`;
  }
  async deleteIfExists(_dir: string, fileName: string): Promise<void> {
    this.files.delete(fileName);
  }
}

class SpyWidgetBridge implements WidgetBridge {
  readonly isAvailable = true;
  readonly pushed: WidgetDisplaySnapshot[] = [];
  clearCount = 0;

  async pushSnapshot(snapshot: WidgetDisplaySnapshot): Promise<void> {
    this.pushed.push(snapshot);
  }

  async clearSnapshot(): Promise<void> {
    this.clearCount += 1;
  }
}

function deterministicRandomBytes(seedStart = 31) {
  let counter = seedStart;
  return (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      counter = (counter + 23) & 0xff;
      out[i] = counter;
    }
    return out;
  };
}

describe('Live Home-Screen Widget Synchronization (M6 Stage 7)', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test('pushes live updates on boot, transaction write, privacy toggle, and clears on guarded ledger reset', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-stage7-'));
    tempDirs.push(baseDir);

    const runtime: LocalFinanceRuntime = await openLocalFinanceRuntime({
      driverFactory: (dbName) =>
        new NodeSqliteTestDriver(dbName, {
          baseDir,
          simulateSqlCipher: true,
          keyRegistry: new Map(),
        }),
      keyStore: new InMemorySecureKeyStore(),
      fileInspector: new FsDatabaseFileInspector(baseDir),
      randomBytes: deterministicRandomBytes(),
      requireSqlCipher: true,
      nowMs: () => Date.UTC(2026, 11, 12, 10, 0, 0),
    });
    runtime.seedDemoData();

    const widgetBridge = new SpyWidgetBridge();
    const backupDeps: BackupWorkflowDeps = {
      fsPort: new MemoryBackupFs(),
      backupDir: '/memory/backups',
      randomBytes: deterministicRandomBytes(71),
      kdf: { algorithm: 'scrypt', N: 16384, r: 8, p: 1 },
    };

    let financeRef: FinanceContextValue | null = null;
    function Harness() {
      financeRef = useFinance();
      return null;
    }

    await render(
      <FinanceProvider
        runtimeFactory={async () => runtime}
        backupDeps={backupDeps}
        widgetBridge={widgetBridge}
      >
        <Harness />
      </FinanceProvider>,
    );

    // 1. Initial boot pushes live SQLCipher snapshot
    await waitFor(() => {
      expect(widgetBridge.pushed.length).toBeGreaterThanOrEqual(1);
    });
    const first = widgetBridge.pushed[widgetBridge.pushed.length - 1]!;
    expect(first.balanceText).toBe('Rs 509,495');
    expect(first.moneyInText).toBe('+Rs 257,500');
    expect(first.moneyOutText).toBe('\u2212Rs 123,530');
    expect(first.budgetBadgeText).toBe('Rs 16,470 left');
    expect(first.privacyHidden).toBe(false);

    // 2. Adding a transaction immediately updates widget snapshot
    const snap = financeRef!.snapshot!;
    const meezan = snap.accounts[0]!.account;
    const groceries = snap.categories.find((c) => c.slug === 'expense.groceries')!;
    await act(async () => {
      financeRef!.createCategorizedTransaction({
        type: 'expense',
        accountId: meezan.id,
        categoryId: groceries.id,
        amountMinorPositive: 5_000_00n,
        localDate: '2026-12-12',
        description: 'Widget sync test purchase',
      });
    });

    await waitFor(() => {
      const latest = widgetBridge.pushed[widgetBridge.pushed.length - 1]!;
      expect(latest.balanceText).toBe('Rs 504,495');
      expect(latest.moneyOutText).toBe('\u2212Rs 128,530');
      expect(latest.budgetBadgeText).toBe('Rs 11,470 left');
    });

    // 3. Toggling privacy mode immediately masks widget payload with zero digits leaked
    await act(async () => {
      financeRef!.togglePrivacy();
    });
    await waitFor(() => {
      const latest = widgetBridge.pushed[widgetBridge.pushed.length - 1]!;
      expect(latest.privacyHidden).toBe(true);
      expect(latest.balanceText).toBe(WIDGET_PRIVACY_MASK);
      expect(latest.moneyInText).toBe(WIDGET_PRIVACY_MASK);
      expect(latest.moneyOutText).toBe(WIDGET_PRIVACY_MASK);
    });

    // 4. Guarded local ledger reset clears widget store & pushes zero/empty state
    let resetExecuted = false;
    await act(async () => {
      financeRef!.setPrivacyHideAmountsDefault(false);
      const resetResult = await financeRef!.resetLocalLedgerWithSafetyBackup(
        'WidgetResetPass2026',
        'export_and_proceed',
      );
      resetExecuted = resetResult.executed;
    });
    expect(resetExecuted).toBe(true);

    await waitFor(() => {
      expect(widgetBridge.clearCount).toBe(1);
      const latest = widgetBridge.pushed[widgetBridge.pushed.length - 1]!;
      expect(latest.balanceText).toBe('Rs 0');
      expect(latest.isEmpty).toBe(true);
      expect(latest.budgetBadgeText).toBeNull();
    });

    runtime.close();
  });

  test('masks widget immediately on cold boot when hide_amounts_default is enabled (zero unmasked flash)', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-stage7-privacy-'));
    tempDirs.push(baseDir);

    const runtime: LocalFinanceRuntime = await openLocalFinanceRuntime({
      driverFactory: (dbName) =>
        new NodeSqliteTestDriver(dbName, {
          baseDir,
          simulateSqlCipher: true,
          keyRegistry: new Map(),
        }),
      keyStore: new InMemorySecureKeyStore(),
      fileInspector: new FsDatabaseFileInspector(baseDir),
      randomBytes: deterministicRandomBytes(97),
      requireSqlCipher: true,
      nowMs: () => Date.UTC(2026, 11, 12, 10, 0, 0),
    });
    runtime.seedDemoData();
    runtime.setPrivacyHideAmountsDefault(true);

    const widgetBridge = new SpyWidgetBridge();
    await render(
      <FinanceProvider runtimeFactory={async () => runtime} widgetBridge={widgetBridge}>
        <></>
      </FinanceProvider>,
    );

    await waitFor(() => {
      expect(widgetBridge.pushed.length).toBeGreaterThanOrEqual(1);
    });

    // Every single pushed snapshot since boot must be masked (zero unmasked balance leaked!)
    for (const pushed of widgetBridge.pushed) {
      expect(pushed.privacyHidden).toBe(true);
      expect(pushed.balanceText).toBe(WIDGET_PRIVACY_MASK);
      expect(pushed.moneyInText).toBe(WIDGET_PRIVACY_MASK);
      expect(pushed.moneyOutText).toBe(WIDGET_PRIVACY_MASK);
      expect(JSON.stringify(pushed)).not.toContain('509');
    }

    runtime.close();
  });
});
