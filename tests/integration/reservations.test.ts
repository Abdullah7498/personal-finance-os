import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openLocalFinanceRuntime } from '@/data/localRuntime';
import {
  exportRuntimeToBackupSnapshot,
  restoreRuntimeFromBackupSnapshot,
} from '@/data/backupBridge';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

it('protects reserved balances across spending, transfers and backup restore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-reservations-'));
  const runtime = await openLocalFinanceRuntime({
    driverFactory: (name) =>
      new NodeSqliteTestDriver(name, {
        baseDir: dir,
        simulateSqlCipher: true,
        keyRegistry: new Map(),
      }),
    keyStore: new InMemorySecureKeyStore(),
    fileInspector: new FsDatabaseFileInspector(dir),
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)),
    requireSqlCipher: true,
  });
  try {
    const bank = runtime.createAccountWithOpeningBalance({
      name: 'Bank',
      kind: 'bank',
      currency: 'PKR',
      openingBalanceMinor: 100_000_00n,
    });
    const wallet = runtime
      .getSnapshot()
      .accounts.find((a) => a.account.name === 'Cash Wallet')!.account;
    const category = runtime.getSnapshot().categories.find((c) => c.kind === 'expense')!;
    runtime.createReservation({
      accountId: bank.id,
      name: 'IELTS',
      amountMinor: 80_000_00n,
      remindOn: '2027-01-15',
    });
    const expense = (amount: bigint) =>
      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: bank.id,
        categoryId: category.id,
        amountMinorPositive: amount,
        localDate: '2026-12-15',
      });
    expect(() => expense(20_001_00n)).toThrow('reserved');
    expect(() =>
      runtime.createTransfer({
        fromAccountId: bank.id,
        toAccountId: wallet.id,
        outAmountMinorPositive: 21_000_00n,
        localDate: '2026-12-15',
      }),
    ).toThrow('reserved');
    expense(20_000_00n);
    expect(
      runtime.getSnapshot().accounts.find((a) => a.account.id === bank.id)!.balance.totalBalance
        .amountMinor,
    ).toBe(80_000_00n);
    const backup = exportRuntimeToBackupSnapshot(runtime);
    runtime.releaseReservation(runtime.getSnapshot().reservations[0]!.id);
    restoreRuntimeFromBackupSnapshot(runtime, backup);
    expect(runtime.getSnapshot().reservations[0]?.amountMinor).toBe(80_000_00n);
    expect(() => expense(100n)).toThrow('reserved');
    runtime.releaseReservation(runtime.getSnapshot().reservations[0]!.id);
    expect(() => expense(100n)).not.toThrow();
  } finally {
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
