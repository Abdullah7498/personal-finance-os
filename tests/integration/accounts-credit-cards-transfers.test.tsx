import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { openLocalFinanceRuntime, type LocalFinanceRuntime } from '@/data/localRuntime';
import { AccountsScreen } from '@/features/accounts/AccountsScreen';
import { FinanceProvider } from '@/features/finance/FinanceProvider';
import { TransferScreen } from '@/features/transfers/TransferScreen';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
let mockRouteParams: Record<string, string> = {};

jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
    back: mockBack,
    replace: mockReplace,
  }),
  useLocalSearchParams: () => mockRouteParams,
}));

jest.mock('react-native-safe-area-context', () => {
  const actual = jest.requireActual('react-native-safe-area-context');
  return {
    ...actual,
    SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

const FIXED_NOW_MS = Date.parse('2026-12-11T10:00:00.000Z');

async function createTestRuntime(): Promise<{
  runtime: LocalFinanceRuntime;
  cleanup: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-stage2-'));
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
        // Ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('M6 Stage 2 — Credit card liability invariants, account edit/archive, and transfers', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockBack.mockClear();
    mockReplace.mockClear();
    mockRouteParams = {};
  });

  it('enforces credit card spend (expense) vs payoff (internal transfer) without double-counting', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const bank = runtime.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 100_000_00n,
      });

      const card = runtime.createAccountWithOpeningBalance({
        name: 'HBL Visa',
        kind: 'credit_card',
        currency: 'PKR',
        institution: 'Habib Bank',
        creditLimitMinor: 150_000_00n,
        billingCycleDay: 5,
        paymentDueDay: 25,
        openingBalanceMinor: 0n,
      });

      const snap0 = runtime.getSnapshot();
      const shoppingCat = snap0.categories.find((c) => c.slug === 'expense.shopping')!;
      expect(snap0.netWorth.amountMinor).toBe(100_000_00n);
      expect(snap0.totalAssets.amountMinor).toBe(100_000_00n);
      expect(snap0.totalLiabilities.amountMinor).toBe(0n);

      // 1. Swipe credit card for Rs 25,000 -> Expense increases owed & reduces net worth immediately
      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: card.id,
        categoryId: shoppingCat.id,
        amountMinorPositive: 25_000_00n,
        localDate: '2026-12-11',
        description: 'Monitor purchase',
      });

      const snapAfterSpend = runtime.getSnapshot();
      const cardAfterSpend = snapAfterSpend.liabilityAccounts.find(
        (a) => a.account.id === card.id,
      )!;
      expect(cardAfterSpend.balance.totalBalance.amountMinor).toBe(-25_000_00n);
      expect(cardAfterSpend.creditCard!.amountOwed.amountMinor).toBe(25_000_00n);
      expect(cardAfterSpend.creditCard!.availableCredit!.amountMinor).toBe(125_000_00n);
      expect(cardAfterSpend.creditCard!.utilizationPercent).toBe(16n);
      expect(cardAfterSpend.creditCard!.isOverLimit).toBe(false);
      expect(snapAfterSpend.totalAssets.amountMinor).toBe(100_000_00n);
      expect(snapAfterSpend.totalLiabilities.amountMinor).toBe(25_000_00n);
      expect(snapAfterSpend.netWorth.amountMinor).toBe(75_000_00n);
      expect(snapAfterSpend.thisMonthCashFlow.totalExpense.amountMinor).toBe(25_000_00n);

      // 2. Pay off Rs 15,000 from Meezan Bank -> HBL Visa (internal transfer)
      runtime.createTransfer({
        fromAccountId: bank.id,
        toAccountId: card.id,
        outAmountMinorPositive: 15_000_00n,
        localDate: '2026-12-11',
        description: 'HBL Visa payment',
      });

      const snapAfterPayoff = runtime.getSnapshot();
      const bankAfter = snapAfterPayoff.assetAccounts.find((a) => a.account.id === bank.id)!;
      const cardAfter = snapAfterPayoff.liabilityAccounts.find((a) => a.account.id === card.id)!;

      expect(bankAfter.balance.totalBalance.amountMinor).toBe(85_000_00n);
      expect(cardAfter.balance.totalBalance.amountMinor).toBe(-10_000_00n);
      expect(cardAfter.creditCard!.amountOwed.amountMinor).toBe(10_000_00n);
      expect(cardAfter.creditCard!.availableCredit!.amountMinor).toBe(140_000_00n);
      expect(cardAfter.creditCard!.utilizationPercent).toBe(6n);

      // Net worth and monthly spending MUST stay completely unchanged by the payoff transfer!
      expect(snapAfterPayoff.totalAssets.amountMinor).toBe(85_000_00n);
      expect(snapAfterPayoff.totalLiabilities.amountMinor).toBe(10_000_00n);
      expect(snapAfterPayoff.netWorth.amountMinor).toBe(75_000_00n);
      expect(snapAfterPayoff.thisMonthCashFlow.totalExpense.amountMinor).toBe(25_000_00n);
      expect(snapAfterPayoff.thisMonthCashFlow.totalIncome.amountMinor).toBe(0n);
      expect(snapAfterPayoff.thisMonthCashFlow.excludedTransferCount).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('edits credit card metadata, archives without losing history, and unarchives cleanly', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const wallet = runtime.createAccountWithOpeningBalance({
        name: 'JazzCash',
        kind: 'mobile_wallet',
        currency: 'PKR',
        openingBalanceMinor: 20_000_00n,
      });

      const card = runtime.createAccountWithOpeningBalance({
        name: 'Alfalah Card',
        kind: 'credit_card',
        currency: 'PKR',
        creditLimitMinor: 100_000_00n,
        billingCycleDay: 4,
        paymentDueDay: 24,
      });

      const groceriesCat = runtime
        .getSnapshot()
        .categories.find((c) => c.slug === 'expense.groceries')!;

      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: wallet.id,
        categoryId: groceriesCat.id,
        amountMinorPositive: 3_000_00n,
        localDate: '2026-12-11',
        description: 'Market run',
      });

      // Edit credit card metadata
      const editedCard = runtime.updateAccount(card.id, {
        name: 'Alfalah Platinum',
        creditLimitMinor: 200_000_00n,
        billingCycleDay: 8,
        paymentDueDay: 28,
        notes: 'Primary travel card',
      });
      expect(editedCard.name).toBe('Alfalah Platinum');
      expect(editedCard.creditLimitMinor).toBe(200_000_00n);
      expect(editedCard.billingCycleDay).toBe(8);
      expect(editedCard.paymentDueDay).toBe(28);
      expect(editedCard.notes).toBe('Primary travel card');

      // Invalid billing day rejected
      expect(() => runtime.updateAccount(card.id, { billingCycleDay: 31 })).toThrow();
      expect(() => runtime.updateAccount(wallet.id, { billingCycleDay: 5 })).toThrow();

      // Archive wallet: excluded from active accounts & net worth, but history preserved!
      runtime.archiveAccount(wallet.id);
      const archivedSnap = runtime.getSnapshot();
      expect(archivedSnap.accounts.some((a) => a.account.id === wallet.id)).toBe(false);
      expect(archivedSnap.archivedAccounts).toHaveLength(1);
      expect(archivedSnap.archivedAccounts[0]!.balance.totalBalance.amountMinor).toBe(17_000_00n);
      expect(archivedSnap.netWorth.amountMinor).toBe(0n);
      expect(archivedSnap.thisMonthCashFlow.totalExpense.amountMinor).toBe(3_000_00n);

      // Unarchive restores balance to active net worth
      runtime.unarchiveAccount(wallet.id);
      const restoredSnap = runtime.getSnapshot();
      expect(restoredSnap.archivedAccounts).toHaveLength(0);
      expect(restoredSnap.netWorth.amountMinor).toBe(17_000_00n);
    } finally {
      cleanup();
    }
  });

  it('rejects same-account transfers and enforces zero-sum & cross-currency implied FX parity', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const pkrBank = runtime.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 100_000_00n,
      });
      const usdAcc = runtime.createAccountWithOpeningBalance({
        name: 'USD Savings',
        kind: 'savings',
        currency: 'USD',
        openingBalanceMinor: 0n,
      });

      // Same-account transfer blocked
      expect(() =>
        runtime.createTransfer({
          fromAccountId: pkrBank.id,
          toAccountId: pkrBank.id,
          outAmountMinorPositive: 5_000_00n,
          localDate: '2026-12-11',
        }),
      ).toThrow();

      // Cross-currency PKR -> USD transfer
      const crossTx = runtime.createTransfer({
        fromAccountId: pkrBank.id,
        toAccountId: usdAcc.id,
        outAmountMinorPositive: 27_950_00n,
        inAmountMinorPositive: 100_00n,
        localDate: '2026-12-11',
        description: 'Convert to USD',
      });

      const outLine = crossTx.aggregate.lines.find((l) => l.role === 'transfer_out')!;
      const inLine = crossTx.aggregate.lines.find((l) => l.role === 'transfer_in')!;
      expect(outLine.fxRateSource).toBe('identity');
      expect(inLine.fxRateSource).toBe('implied_transfer');
      expect(inLine.fxRate).toBe('279.5');
      expect(outLine.reportingAmountMinor).toBe(-27_950_00n);
      expect(inLine.reportingAmountMinor).toBe(27_950_00n);

      const snap = runtime.getSnapshot();
      expect(snap.netWorth.amountMinor).toBe(100_000_00n);
      expect(snap.thisMonthCashFlow.totalIncome.amountMinor).toBe(0n);
      expect(snap.thisMonthCashFlow.totalExpense.amountMinor).toBe(0n);
      expect(snap.thisMonthCashFlow.excludedTransferCount).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('renders AccountsScreen with separated Assets, Credit Cards, collapsible Archived Accounts, and Pay Card action', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      runtime.seedDemoData();
      const cash = runtime
        .getSnapshot()
        .assetAccounts.find((a) => a.account.name === 'Cash Wallet')!;
      runtime.archiveAccount(cash.account.id);

      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <AccountsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getAllByText('Assets').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText('Credit cards & debt')).toBeTruthy();
        expect(screen.getByText('HBL Visa')).toBeTruthy();
        expect(screen.getByText('Available Rs 135,500')).toBeTruthy();
        expect(screen.getByText('Archived accounts (1)')).toBeTruthy();
      });

      // Archived account hidden until expanded
      expect(screen.queryByText('Cash Wallet')).toBeNull();
      await fireEvent.press(screen.getByText('Archived accounts (1)'));
      expect(screen.getByText('Cash Wallet')).toBeTruthy();

      // Pay card launches TransferScreen pre-filled with HBL Visa
      await fireEvent.press(screen.getByLabelText('Pay HBL Visa'));
      expect(mockPush).toHaveBeenCalledWith(
        expect.objectContaining({
          pathname: '/transfer/new',
          params: expect.objectContaining({
            suggestedAmountMinor: '1450000',
          }),
        }),
      );
    } finally {
      cleanup();
    }
  });

  it('completes a credit card payoff through TransferScreen UI without inflating monthly expenses', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      runtime.seedDemoData();
      const snapBefore = runtime.getSnapshot();
      const hblVisa = snapBefore.liabilityAccounts.find((a) => a.account.name === 'HBL Visa')!;
      const expenseBefore = snapBefore.thisMonthCashFlow.totalExpense.amountMinor;
      mockRouteParams = {
        toAccountId: hblVisa.account.id,
        suggestedAmountMinor: hblVisa.creditCard!.amountOwed.amountMinor.toString(),
      };

      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <TransferScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('Pay card')).toBeTruthy();
        expect(screen.getByText('Pay full balance (Rs 14,500)')).toBeTruthy();
      });

      await fireEvent.press(screen.getByText('Record card payment'));

      expect(mockBack).toHaveBeenCalledTimes(1);
      const snapAfter = runtime.getSnapshot();
      const hblVisaAfter = snapAfter.liabilityAccounts.find((a) => a.account.name === 'HBL Visa')!;
      expect(hblVisaAfter.creditCard!.amountOwed.amountMinor).toBe(0n);
      expect(snapAfter.thisMonthCashFlow.totalExpense.amountMinor).toBe(expenseBefore);
    } finally {
      cleanup();
    }
  });

  it('keeps liquidAssets untouched on credit card expense and reduces both bank asset and card liability on bill payment transfer', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const bank = runtime.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 100_000_00n,
      });
      const card = runtime.createAccountWithOpeningBalance({
        name: 'HBL Visa',
        kind: 'credit_card',
        currency: 'PKR',
        openingBalanceMinor: 0n,
        creditLimitMinor: 50_000_00n,
      });
      const groceries = runtime
        .getSnapshot()
        .categories.find((c) => c.slug === 'expense.groceries')!;

      // 1. Spend Rs 6,000 on the credit card
      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: card.id,
        categoryId: groceries.id,
        amountMinorPositive: 6_000_00n,
        localDate: '2026-12-12',
        description: 'Card groceries',
      });

      const afterPurchase = runtime.getSnapshot();
      const bankAfterPurchase = afterPurchase.assetAccounts.find((a) => a.account.id === bank.id)!;
      const cardAfterPurchase = afterPurchase.liabilityAccounts.find(
        (a) => a.account.id === card.id,
      )!;
      expect(bankAfterPurchase.balance.totalBalance.amountMinor).toBe(100_000_00n);
      expect(afterPurchase.liquidAssets.amountMinor).toBe(100_000_00n);
      expect(afterPurchase.totalAssets.amountMinor).toBe(100_000_00n);
      expect(cardAfterPurchase.creditCard!.amountOwed.amountMinor).toBe(6_000_00n);
      expect(cardAfterPurchase.creditCard!.availableCredit!.amountMinor).toBe(44_000_00n);
      expect(afterPurchase.totalLiabilities.amountMinor).toBe(6_000_00n);
      expect(afterPurchase.netWorth.amountMinor).toBe(94_000_00n);
      expect(afterPurchase.thisMonthCashFlow.totalExpense.amountMinor).toBe(6_000_00n);

      // 2. Pay the Rs 6,000 credit card bill from Meezan Bank via internal transfer
      runtime.createTransfer({
        fromAccountId: bank.id,
        toAccountId: card.id,
        outAmountMinorPositive: 6_000_00n,
        localDate: '2026-12-12',
        description: 'HBL Visa bill payment',
      });

      const afterPayoff = runtime.getSnapshot();
      const bankAfterPayoff = afterPayoff.assetAccounts.find((a) => a.account.id === bank.id)!;
      const cardAfterPayoff = afterPayoff.liabilityAccounts.find((a) => a.account.id === card.id)!;
      expect(bankAfterPayoff.balance.totalBalance.amountMinor).toBe(94_000_00n);
      expect(afterPayoff.liquidAssets.amountMinor).toBe(94_000_00n);
      expect(cardAfterPayoff.creditCard!.amountOwed.amountMinor).toBe(0n);
      expect(cardAfterPayoff.creditCard!.availableCredit!.amountMinor).toBe(50_000_00n);
      expect(afterPayoff.totalLiabilities.amountMinor).toBe(0n);
      expect(afterPayoff.netWorth.amountMinor).toBe(94_000_00n);
      // Bill payment transfer must not count as a second expense
      expect(afterPayoff.thisMonthCashFlow.totalExpense.amountMinor).toBe(6_000_00n);
    } finally {
      cleanup();
    }
  });
});
