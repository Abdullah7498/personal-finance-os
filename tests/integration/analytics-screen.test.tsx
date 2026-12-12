import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { openLocalFinanceRuntime, type LocalFinanceRuntime } from '@/data/localRuntime';
import { AnalyticsScreen } from '@/features/analytics/AnalyticsScreen';
import { FinanceProvider } from '@/features/finance/FinanceProvider';
import { TransactionsScreen } from '@/features/transactions/TransactionsScreen';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-stage3-'));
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

describe('M6 Stage 3 — Analytics Screen backed by local encrypted SQLite', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockBack.mockClear();
    mockReplace.mockClear();
    mockRouteParams = {};
  });

  it('shows a genuine empty state when no accounts or transactions exist', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <AnalyticsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('Cash Wallet')).toBeTruthy();
      });
      expect(screen.getByText('Reporting in PKR')).toBeTruthy();
      expect(
        screen.getByText('Six-month income and spending bars will appear once entries are logged.'),
      ).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it('renders live SQLite cash flow, refund offsets, excluded transfers, category drill-down, and period switching', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const seeded = runtime.seedDemoData();
      const meezan = seeded.accounts.find((a) => a.account.name === 'Meezan Bank')!.account;
      const groceriesCat = seeded.categories.find((c) => c.slug === 'expense.groceries')!;
      const salaryCat = seeded.categories.find((c) => c.slug === 'income.salary')!;

      // Add real November 2026 entries so multi-month switching & MoM comparison are live
      runtime.createCategorizedTransaction({
        type: 'income',
        accountId: meezan.id,
        categoryId: salaryCat.id,
        amountMinorPositive: 200_000_00n,
        localDate: '2026-11-02',
        description: 'November salary',
      });
      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: meezan.id,
        categoryId: groceriesCat.id,
        amountMinorPositive: 100_000_00n,
        localDate: '2026-11-15',
        description: 'November bulk supplies',
      });

      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <AnalyticsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('December 2026')).toBeTruthy();
      });

      // Exact December bigint figures (257,500 income - 123,530 net expense = +133,970, 52% saved)
      expect(screen.getByText('December net cash flow')).toBeTruthy();
      expect(screen.getByText('52% saved')).toBeTruthy();
      expect(screen.getByText(/Spending up 24% vs November/)).toBeTruthy();
      expect(screen.getByText(/Gross spend Rs 125,730 minus Rs 2,200 in refunds/)).toBeTruthy();
      expect(screen.getByText(/3 internal transfers excluded from cash flow/)).toBeTruthy();

      // Category breakdown displays Housing + Shopping refund offset
      expect(screen.getByText('Housing')).toBeTruthy();
      expect(screen.getByText(/Rs 2,200 refund offset/)).toBeTruthy();

      // Currency & accounts distribution shows PKR + USD native/reporting exposure
      expect(screen.getByText('Currency & accounts')).toBeTruthy();
      expect(screen.getByText('USD')).toBeTruthy();
      expect(screen.getByText(/Native \$ 450\.00/)).toBeTruthy();

      // Tapping a category navigates to filtered Activity with categoryId & monthKey
      await fireEvent.press(screen.getByText('Housing'));
      expect(mockPush).toHaveBeenCalledWith(
        expect.objectContaining({
          pathname: '/(tabs)/activity',
          params: expect.objectContaining({
            monthKey: '2026-12',
          }),
        }),
      );

      // Tapping excluded transfers banner navigates to filtered Activity (type=transfer)
      mockPush.mockClear();
      await fireEvent.press(screen.getByLabelText('View excluded transfers'));
      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/(tabs)/activity',
        params: { type: 'transfer', monthKey: '2026-12' },
      });

      // Switch category breakdown to Income
      await fireEvent.press(screen.getByText('Income'));
      expect(screen.getByText('Salary')).toBeTruthy();
      expect(screen.getByText('Freelance')).toBeTruthy();

      // Step to previous month (November 2026) and verify real November numbers
      await fireEvent.press(screen.getByLabelText('Previous month'));
      await waitFor(() => {
        expect(screen.getByText('November 2026')).toBeTruthy();
        expect(screen.getByText('50% saved')).toBeTruthy();
      });

      // Toggle All time
      await fireEvent.press(screen.getByText('All time'));
      await waitFor(() => {
        expect(screen.getByText('All-time net cash flow')).toBeTruthy();
      });
    } finally {
      cleanup();
    }
  });

  it('honors incoming categoryId, type, and monthKey route params on TransactionsScreen', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const seeded = runtime.seedDemoData();
      const groceriesCat = seeded.categories.find((c) => c.slug === 'expense.groceries')!;
      mockRouteParams = {
        categoryId: groceriesCat.id,
        monthKey: '2026-12',
      };

      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <TransactionsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('December 2026')).toBeTruthy();
        expect(screen.getByText('2 entries')).toBeTruthy();
      });
      expect(screen.getByText('Imtiaz Super Market')).toBeTruthy();
      expect(screen.getByText('Fresh fruit & bakery')).toBeTruthy();
      expect(screen.queryByText('Apartment rent')).toBeNull();
    } finally {
      cleanup();
    }
  });
});
