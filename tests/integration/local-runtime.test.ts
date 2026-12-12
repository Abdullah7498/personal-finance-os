import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  filterStoredTransactions,
  openLocalFinanceRuntime,
  type LocalFinanceRuntime,
} from '@/data/localRuntime';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const FIXED_NOW_MS = Date.parse('2026-12-11T10:00:00.000Z');

async function createTestRuntime(): Promise<{
  runtime: LocalFinanceRuntime;
  cleanup: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-runtime-'));
  const keyRegistry = new Map<string, string>();
  const runtime = await openLocalFinanceRuntime({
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

  return {
    runtime,
    cleanup: () => {
      try {
        runtime.close();
      } catch {
        // Ignore double close
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('M6 LocalFinanceRuntime (SQLite-backed balances, cash flow, and demo seeding)', () => {
  it('boots cleanly into a genuine empty ledger with default categories and zero hardcoded numbers', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const snap = runtime.getSnapshot();
      expect(snap.ledger.name).toBe('Personal');
      expect(snap.ledger.reportingCurrency).toBe('PKR');
      expect(snap.accounts).toHaveLength(1);
      expect(snap.accounts[0]?.account.name).toBe('Cash Wallet');
      expect(snap.accounts[0]?.account.kind).toBe('cash');
      expect(snap.accounts[0]?.account.currency).toBe('PKR');
      expect(snap.accounts[0]?.balance.totalBalance.amountMinor).toBe(0n);
      expect(snap.transactions).toHaveLength(0);
      expect(snap.netWorth.amountMinor).toBe(0n);
      expect(snap.thisMonthCashFlow.totalIncome.amountMinor).toBe(0n);
      expect(snap.thisMonthCashFlow.totalExpense.amountMinor).toBe(0n);
      expect(snap.categories.length).toBeGreaterThanOrEqual(12);
      expect(snap.demoDataLoaded).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('seeds opt-in demo data preserving financial invariants (transfers excluded, refunds reduce expense, opening balances excluded)', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const snap = runtime.seedDemoData();
      expect(snap.demoDataLoaded).toBe(true);
      expect(snap.accounts).toHaveLength(5);
      expect(snap.assetAccounts).toHaveLength(4);
      expect(snap.liabilityAccounts).toHaveLength(1);

      // Income = 215,000 + 42,500 = 257,500 PKR (opening balances and transfers NEVER counted!)
      expect(snap.thisMonthCashFlow.totalIncome.amountMinor).toBe(257_500_00n);

      // Expenses = 55,000 + 14,650 + 11,480 + 4,800 + 9,200 - 2,200 (refund) + 3,650 + 2,450 + 24,500 (HBL Visa) = 123,530 PKR
      // Note: Rs 10,000 HBL Visa payoff transfer is NOT double-counted as an expense!
      expect(snap.thisMonthCashFlow.totalExpense.amountMinor).toBe(123_530_00n);

      // Net cash flow = 257,500 - 123,530 = +133,970 PKR
      expect(snap.thisMonthCashFlow.netCashFlow.amountMinor).toBe(133_970_00n);

      // All 3 transfers (PKR->PKR, PKR->USD, and Bank->CreditCard payoff) explicitly excluded!
      expect(snap.thisMonthCashFlow.excludedTransferCount).toBe(3);

      // USD Savings balance: $350 opening + $100 transfer = $450.00 (45000 cents)
      const usdAcc = snap.accounts.find((a) => a.account.currency === 'USD');
      expect(usdAcc).toBeDefined();
      expect(usdAcc!.balance.totalBalance.amountMinor).toBe(450_00n);

      // HBL Visa credit card: Rs 24,500 spend - Rs 10,000 payment = Rs 14,500 owed; Rs 135,500 available
      const visaAcc = snap.liabilityAccounts.find((a) => a.account.name === 'HBL Visa');
      expect(visaAcc).toBeDefined();
      expect(visaAcc!.creditCard!.amountOwed.amountMinor).toBe(14_500_00n);
      expect(visaAcc!.creditCard!.availableCredit!.amountMinor).toBe(135_500_00n);

      // Total net worth = opening balances (375,525) + net cash flow (133,970) = 509,495 PKR
      expect(snap.netWorth.amountMinor).toBe(509_495_00n);
      expect(snap.totalLiabilities.amountMinor).toBe(14_500_00n);
    } finally {
      cleanup();
    }
  });

  it('supports create, edit, void, unvoid, soft-delete, revisions, and search/filtering end-to-end', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const acc = runtime.createAccountWithOpeningBalance({
        name: 'HBL Current',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 50_000_00n,
      });

      const snap0 = runtime.getSnapshot();
      const groceriesCat = snap0.categories.find((c) => c.slug === 'expense.groceries')!;
      const diningCat = snap0.categories.find((c) => c.slug === 'expense.dining')!;

      const created = runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: acc.id,
        categoryId: groceriesCat.id,
        amountMinorPositive: 3_500_00n,
        localDate: '2026-12-11',
        description: 'Al-Fatah Market',
        notes: 'Coffee beans',
      });

      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(46_500_00n);
      expect(runtime.getSnapshot().thisMonthCashFlow.totalExpense.amountMinor).toBe(3_500_00n);

      // Edit description, category, and amount
      runtime.updateTransactionDetails(created.aggregate.id, {
        description: 'Al-Fatah Bistro',
        categoryId: diningCat.id,
        amountMinorPositive: 4_000_00n,
      });
      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(46_000_00n);
      expect(runtime.getRevisions(created.aggregate.id)).toHaveLength(2);

      // Search & filter
      const snapAfterEdit = runtime.getSnapshot();
      const searchHits = filterStoredTransactions(
        snapAfterEdit.transactions,
        { query: 'bistro', type: 'all', accountId: null, categoryId: null },
        snapAfterEdit.accountsById,
        snapAfterEdit.categoriesById,
      );
      expect(searchHits).toHaveLength(1);
      expect(searchHits[0]!.aggregate.id).toBe(created.aggregate.id);

      // Void removes impact from balance and cash flow without erasing history
      runtime.voidTransaction(created.aggregate.id);
      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(50_000_00n);
      expect(runtime.getSnapshot().thisMonthCashFlow.totalExpense.amountMinor).toBe(0n);

      // Unvoid restores impact
      runtime.unvoidTransaction(created.aggregate.id);
      expect(runtime.getSnapshot().netWorth.amountMinor).toBe(46_000_00n);

      // Soft delete removes from active list and balances
      runtime.deleteTransaction(created.aggregate.id);
      const finalSnap = runtime.getSnapshot();
      expect(finalSnap.netWorth.amountMinor).toBe(50_000_00n);
      expect(finalSnap.transactions.some((t) => t.aggregate.id === created.aggregate.id)).toBe(
        false,
      );
      expect(runtime.getRevisions(created.aggregate.id)).toHaveLength(5);
    } finally {
      cleanup();
    }
  });
});
