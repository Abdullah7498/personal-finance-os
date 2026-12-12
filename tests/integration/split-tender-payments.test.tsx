import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import type { Uuid } from '@/core/ids';
import {
  exportRuntimeToBackupSnapshot,
  LOCAL_BACKUP_SCHEMA_VERSION,
  restoreRuntimeFromBackupSnapshot,
} from '@/data/backupBridge';
import {
  deriveSnapshotBudgetSummary,
  openLocalFinanceRuntime,
  type LocalFinanceRuntime,
} from '@/data/localRuntime';
import { derivePeriodAnalytics } from '@/domain/transactions';
import { FinanceProvider } from '@/features/finance/FinanceProvider';
import { AddTransactionScreen } from '@/features/transactions/AddTransactionScreen';
import { TransactionDetailScreen } from '@/features/transactions/TransactionDetailScreen';
import { TransactionsScreen } from '@/features/transactions/TransactionsScreen';
import {
  decryptBackup,
  encryptBackup,
  MIN_ARGON2ID_M_KIB,
  MIN_ARGON2ID_T,
  type BackupSnapshotV1,
} from '@/services/backup';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
let mockSearchParams: Record<string, string> = {};

jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
    back: mockBack,
    replace: mockReplace,
  }),
  useLocalSearchParams: () => mockSearchParams,
}));

jest.mock('react-native-safe-area-context', () => {
  const actual = jest.requireActual('react-native-safe-area-context');
  return {
    ...actual,
    SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

const FIXED_NOW_MS = Date.parse('2026-12-12T10:00:00.000Z');
const TEST_KDF_PARAMS = { t: MIN_ARGON2ID_T, m: MIN_ARGON2ID_M_KIB, p: 1 } as const;

function makeRuntimeHarness(): {
  factory: () => Promise<LocalFinanceRuntime>;
  getRuntime: () => LocalFinanceRuntime;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-split-'));
  const keyRegistry = new Map<string, string>();
  let openRuntime: LocalFinanceRuntime | null = null;

  return {
    factory: async () => {
      openRuntime = await openLocalFinanceRuntime({
        driverFactory: (dbFileName) =>
          new NodeSqliteTestDriver(dbFileName, {
            baseDir: dir,
            simulateSqlCipher: true,
            keyRegistry,
          }),
        keyStore: new InMemorySecureKeyStore(),
        fileInspector: new FsDatabaseFileInspector(dir),
        randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)),
        requireSqlCipher: true,
        nowMs: () => FIXED_NOW_MS,
      });
      return openRuntime;
    },
    getRuntime: () => {
      if (!openRuntime) {
        throw new Error('Runtime has not been opened yet.');
      }
      return openRuntime;
    },
    cleanup: () => {
      try {
        openRuntime?.close();
      } catch {
        // Ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedThreeAccounts(rt: LocalFinanceRuntime): {
  cashId: Uuid;
  bankId: Uuid;
  cardId: Uuid;
  diningCatId: Uuid;
  groceriesCatId: Uuid;
} {
  rt.db.driver.run('DELETE FROM accounts;');
  const cash = rt.createAccountWithOpeningBalance({
    name: 'Cash Wallet',
    kind: 'cash',
    currency: 'PKR',
    openingBalanceMinor: 5_000_00n,
    localDate: '2026-12-01',
  });
  const bank = rt.createAccountWithOpeningBalance({
    name: 'Meezan Bank',
    kind: 'bank',
    currency: 'PKR',
    openingBalanceMinor: 50_000_00n,
    localDate: '2026-12-01',
  });
  const card = rt.createAccountWithOpeningBalance({
    name: 'HBL Visa',
    kind: 'credit_card',
    currency: 'PKR',
    creditLimitMinor: 100_000_00n,
    openingBalanceMinor: -5_000_00n, // Rs 5,000 existing balance owed
    localDate: '2026-12-01',
  });

  const snap = rt.getSnapshot();
  const diningCat = snap.categories.find((c) => c.slug === 'expense.dining')!;
  const groceriesCat = snap.categories.find((c) => c.slug === 'expense.groceries')!;
  return {
    cashId: cash.id,
    bankId: bank.id,
    cardId: card.id,
    diningCatId: diningCat.id,
    groceriesCatId: groceriesCat.id,
  };
}

describe('M6 Stage 8 — Split-Tender / Multi-Account Payments Integration', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockBack.mockClear();
    mockReplace.mockClear();
    mockSearchParams = {};
  });

  it('persists 3-leg split expense (cash + bank + credit card), single-counts budgets/analytics, and survives encrypted backup restore', async () => {
    const harness = makeRuntimeHarness();
    try {
      const rt = await harness.factory();
      const { cashId, bankId, cardId, diningCatId } = seedThreeAccounts(rt);

      rt.setMonthlyOverallBudget(30_000_00n);
      rt.upsertCategoryBudget(diningCatId, 15_000_00n);

      // Also create an internal transfer to confirm transfers stay excluded
      rt.createTransfer({
        fromAccountId: bankId,
        toAccountId: cashId,
        outAmountMinorPositive: 2_000_00n,
        localDate: '2026-12-10',
        description: 'ATM withdrawal',
      });

      // Create 3-leg split-tender expense: Rs 10,000 = Rs 2,500 Cash + Rs 4,500 Bank + Rs 3,000 HBL Visa
      const created = rt.createCategorizedTransaction({
        type: 'expense',
        accountId: cashId,
        categoryId: diningCatId,
        amountMinorPositive: 10_000_00n,
        localDate: '2026-12-12',
        description: 'Family celebration dinner',
        splitLegs: [
          { accountId: cashId, amountMinorPositive: 2_500_00n },
          { accountId: bankId, amountMinorPositive: 4_500_00n },
          { accountId: cardId, amountMinorPositive: 3_000_00n },
        ],
      });

      expect(created.aggregate.lines).toHaveLength(3);

      const snap = rt.getSnapshot();
      const cashAcc = snap.accounts.find((a) => a.account.id === cashId)!;
      const bankAcc = snap.accounts.find((a) => a.account.id === bankId)!;
      const cardAcc = snap.accounts.find((a) => a.account.id === cardId)!;

      // Cash: 5,000 + 2,000 (transfer in) - 2,500 = 4,500
      expect(cashAcc.balance.totalBalance.amountMinor).toBe(4_500_00n);
      // Bank: 50,000 - 2,000 (transfer out) - 4,500 = 43,500
      expect(bankAcc.balance.totalBalance.amountMinor).toBe(43_500_00n);
      // HBL Visa Credit Card: owed 5,000 + 3,000 = 8,000 owed (-8,000 balance)
      expect(cardAcc.balance.totalBalance.amountMinor).toBe(-8_000_00n);
      expect(cardAcc.creditCard?.amountOwed.amountMinor).toBe(8_000_00n);
      expect(cardAcc.creditCard?.availableCredit?.amountMinor).toBe(92_000_00n);

      // Single-counted monthly expense & category budget (Rs 10,000 once, NEVER 30,000!)
      expect(snap.thisMonthCashFlow.totalExpense.amountMinor).toBe(10_000_00n);
      expect(snap.thisMonthCashFlow.excludedTransferCount).toBe(1);
      const budgetSummary = deriveSnapshotBudgetSummary(snap, '2026-12');
      expect(budgetSummary.totalSpent.amountMinor).toBe(10_000_00n);
      expect(budgetSummary.categories[0]!.spent.amountMinor).toBe(10_000_00n);

      // Analytics counts 1 active cash-flow transaction (not 3)
      const analytics = derivePeriodAnalytics({
        period: { kind: 'month', monthKey: '2026-12' },
        currentMonthKey: '2026-12',
        reportingCurrency: 'PKR',
        transactions: snap.transactions.map((t) => t.aggregate),
        accounts: snap.accounts.map((a) => ({
          accountId: a.account.id,
          kind: a.account.kind,
          currency: a.account.currency,
          includeInNetWorth: a.account.includeInNetWorth,
          archived: false,
          nativeBalance: a.balance.totalBalance,
          reportingBalance: a.reportingBalance,
        })),
      });
      expect(analytics.activeCashFlowTxCount).toBe(1);
      expect(analytics.cashFlow.totalExpense.amountMinor).toBe(10_000_00n);
      expect(analytics.expenseCategories[0]!.transactionCount).toBe(1);

      // Encrypted backup -> wipe -> restore preserves all 3 split legs & balances verbatim
      const exported = exportRuntimeToBackupSnapshot(rt);
      const encrypted = await encryptBackup(
        exported as unknown as BackupSnapshotV1,
        { mode: 'passphrase', passphrase: 'stage8-strong-passphrase-2026' },
        {
          kdf: { algorithm: 'argon2id', ...TEST_KDF_PARAMS },
          randomBytes: (n: number) => new Uint8Array(crypto.randomBytes(n)),
        },
      );
      const decrypted = await decryptBackup(
        encrypted.bytes,
        {
          mode: 'passphrase',
          passphrase: 'stage8-strong-passphrase-2026',
        },
        { maxSupportedSchemaVersion: LOCAL_BACKUP_SCHEMA_VERSION },
      );

      rt.wipeLocalLedgerData();
      expect(rt.getSnapshot().accounts).toHaveLength(1);
      expect(rt.getSnapshot().accounts[0]?.account.name).toBe('Cash Wallet');
      expect(rt.outboxRepo.countPending()).toBe(0);

      restoreRuntimeFromBackupSnapshot(
        rt,
        decrypted.snapshot as unknown as ReturnType<typeof exportRuntimeToBackupSnapshot>,
      );

      const restoredSnap = rt.getSnapshot();
      const restoredTx = restoredSnap.transactions.find(
        (t) => t.aggregate.id === created.aggregate.id,
      )!;
      expect(restoredTx.aggregate.lines).toHaveLength(3);
      expect(restoredTx.aggregate.lines.map((l) => l.accountId)).toEqual([cashId, bankId, cardId]);
      expect(restoredTx.aggregate.lines.map((l) => l.amountMinor)).toEqual([
        -2_500_00n,
        -4_500_00n,
        -3_000_00n,
      ]);
      expect(
        restoredSnap.accounts.find((a) => a.account.id === cardId)!.creditCard?.amountOwed
          .amountMinor,
      ).toBe(8_000_00n);
      expect(restoredSnap.thisMonthCashFlow.totalExpense.amountMinor).toBe(10_000_00n);
    } finally {
      harness.cleanup();
    }
  }, 20_000);

  it('creates a 3-leg split expense through AddTransactionScreen UI with live bigint validation', async () => {
    const harness = makeRuntimeHarness();
    try {
      const seededFactory = async () => {
        const rt = await harness.factory();
        seedThreeAccounts(rt);
        return rt;
      };

      const screen = await render(
        <FinanceProvider runtimeFactory={seededFactory}>
          <AddTransactionScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByLabelText('Split across accounts')).toBeTruthy();
      });

      // Enable split-tender mode
      await fireEvent(screen.getByLabelText('Split across accounts'), 'valueChange', true);

      await waitFor(() => {
        expect(screen.getByLabelText('Total split amount')).toBeTruthy();
      });

      // Enter total Rs 12,500
      await fireEvent.changeText(screen.getByLabelText('Total split amount'), '12500');

      // Add a 3rd leg (auto-selects HBL Visa)
      await fireEvent.press(screen.getByLabelText('Add another account'));

      await waitFor(() => {
        expect(screen.getByLabelText('Payment leg 3 amount')).toBeTruthy();
      });

      // Enter Rs 2,500 on leg 1, Rs 5,000 on leg 2, then tap Fill rest on leg 3 (= Rs 5,000)
      await fireEvent.changeText(screen.getByLabelText('Payment leg 1 amount'), '2500');
      await fireEvent.changeText(screen.getByLabelText('Payment leg 2 amount'), '5000');

      await waitFor(() => {
        expect(screen.getByLabelText('Fill remaining into account 3')).toBeTruthy();
      });
      await fireEvent.press(screen.getByLabelText('Fill remaining into account 3'));

      await waitFor(() => {
        expect(screen.getByText('Matched')).toBeTruthy();
      });

      await fireEvent.changeText(
        screen.getByPlaceholderText('Description or merchant (optional)'),
        'Split electronics purchase',
      );
      await fireEvent.press(screen.getByText('Save expense'));

      await waitFor(() => {
        expect(mockBack).toHaveBeenCalledTimes(1);
      });

      const snap = harness.getRuntime().getSnapshot();
      const savedTx = snap.transactions.find(
        (t) => t.aggregate.description === 'Split electronics purchase',
      )!;
      expect(savedTx).toBeTruthy();
      expect(savedTx.aggregate.lines).toHaveLength(3);
      expect(savedTx.aggregate.lines.map((l) => l.amountMinor)).toEqual([
        -2_500_00n,
        -5_000_00n,
        -5_000_00n,
      ]);
      // Credit card liability increased by Rs 5,000 (from Rs 5,000 to Rs 10,000 owed)
      const hbl = snap.accounts.find((a) => a.account.name === 'HBL Visa')!;
      expect(hbl.creditCard?.amountOwed.amountMinor).toBe(10_000_00n);
    } finally {
      harness.cleanup();
    }
  });

  it('renders multi-account badge in Activity and lists/edits/voids split legs in TransactionDetailScreen', async () => {
    const activityHarness = makeRuntimeHarness();
    const detailHarness = makeRuntimeHarness();
    try {
      const seededActivityFactory = async () => {
        const rt = await activityHarness.factory();
        const { cashId, bankId, cardId, diningCatId } = seedThreeAccounts(rt);
        rt.createCategorizedTransaction({
          type: 'expense',
          accountId: cashId,
          categoryId: diningCatId,
          amountMinorPositive: 9_000_00n,
          localDate: '2026-12-12',
          description: 'Weekend feast',
          splitLegs: [
            { accountId: cashId, amountMinorPositive: 2_000_00n },
            { accountId: bankId, amountMinorPositive: 4_000_00n },
            { accountId: cardId, amountMinorPositive: 3_000_00n },
          ],
        });
        return rt;
      };

      // 1. Verify Activity row displays multi-account badge
      const activity = await render(
        <FinanceProvider runtimeFactory={seededActivityFactory}>
          <TransactionsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(activity.getByText('Weekend feast')).toBeTruthy();
        expect(activity.getByText('Cash Wallet + 2 more')).toBeTruthy();
      });
      activity.unmount();

      // 2. Verify Detail screen lists every leg, edits leg amounts cleanly, and voids/restores
      const detailRuntime = await detailHarness.factory();
      const { cashId, bankId, cardId, diningCatId } = seedThreeAccounts(detailRuntime);
      const created = detailRuntime.createCategorizedTransaction({
        type: 'expense',
        accountId: cashId,
        categoryId: diningCatId,
        amountMinorPositive: 9_000_00n,
        localDate: '2026-12-12',
        description: 'Weekend feast',
        splitLegs: [
          { accountId: cashId, amountMinorPositive: 2_000_00n },
          { accountId: bankId, amountMinorPositive: 4_000_00n },
          { accountId: cardId, amountMinorPositive: 3_000_00n },
        ],
      });
      mockSearchParams = { id: created.aggregate.id };

      const detail = await render(
        <FinanceProvider runtimeFactory={async () => detailRuntime}>
          <TransactionDetailScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(detail.getByText('Payment split')).toBeTruthy();
        expect(detail.getByText('3 accounts')).toBeTruthy();
        expect(detail.getByText('Cash Wallet')).toBeTruthy();
        expect(detail.getByText('Meezan Bank')).toBeTruthy();
        expect(detail.getByText('HBL Visa')).toBeTruthy();
        expect(detail.getByText('Credit card · Adds to balance owed')).toBeTruthy();
      });

      // Enter edit mode and adjust leg 3 from 3,000 -> 4,000 (total becomes 10,000)
      await fireEvent.press(detail.getByLabelText('Edit transaction'));
      await waitFor(() => {
        expect(detail.getByLabelText('Edit payment leg 3 amount')).toBeTruthy();
      });
      await fireEvent.changeText(detail.getByLabelText('Edit payment leg 3 amount'), '4000');
      await fireEvent.press(detail.getByText('Save changes'));

      await waitFor(() => {
        expect(detail.getByText('Payment split')).toBeTruthy();
      });
      const updatedSnap = detailHarness.getRuntime().getSnapshot();
      expect(updatedSnap.thisMonthCashFlow.totalExpense.amountMinor).toBe(10_000_00n);
      const updatedCard = updatedSnap.accounts.find((a) => a.account.name === 'HBL Visa')!;
      expect(updatedCard.creditCard?.amountOwed.amountMinor).toBe(9_000_00n);

      // Void split transaction -> all 3 legs excluded from balances and cash flow
      await fireEvent.press(detail.getByText('Void transaction'));
      await waitFor(() => {
        expect(detail.getByText('Restore transaction')).toBeTruthy();
      });
      const voidedSnap = detailHarness.getRuntime().getSnapshot();
      expect(voidedSnap.thisMonthCashFlow.totalExpense.amountMinor).toBe(0n);
      expect(
        voidedSnap.accounts.find((a) => a.account.name === 'HBL Visa')!.creditCard?.amountOwed
          .amountMinor,
      ).toBe(5_000_00n);
    } finally {
      activityHarness.cleanup();
      detailHarness.cleanup();
    }
  });
});
