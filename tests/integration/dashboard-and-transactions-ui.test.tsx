import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { openLocalFinanceRuntime, type LocalFinanceRuntime } from '@/data/localRuntime';
import { CommandCenterScreen } from '@/features/dashboard/CommandCenterScreen';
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

const FIXED_NOW_MS = Date.parse('2026-12-11T10:00:00.000Z');

function makeRuntimeFactory(): {
  factory: () => Promise<LocalFinanceRuntime>;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-ui-'));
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

describe('M6 Command Center & Transactions UI integration (SQLite-backed)', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockBack.mockClear();
    mockReplace.mockClear();
  });

  it('shows empty state first, loads opt-in sample data into SQLite, and toggles privacy masking', async () => {
    const { factory, cleanup } = makeRuntimeFactory();
    try {
      const screen = await render(
        <FinanceProvider runtimeFactory={factory}>
          <CommandCenterScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('Cash Wallet')).toBeTruthy();
        expect(screen.getByText('No transactions yet')).toBeTruthy();
      });
      expect(
        screen.getByText('Want to preview with realistic entries? Tap to load sample data'),
      ).toBeTruthy();

      await fireEvent.press(
        screen.getByText('Want to preview with realistic entries? Tap to load sample data'),
      );

      await waitFor(() => {
        expect(screen.getByText('Meezan Bank')).toBeTruthy();
        expect(screen.getByText('JazzCash')).toBeTruthy();
        expect(screen.getByText('USD Savings')).toBeTruthy();
        expect(screen.getByText('HBL Visa')).toBeTruthy();
        expect(screen.getByText('3 transfers excluded')).toBeTruthy();
      });

      // Toggle privacy masking
      await fireEvent.press(screen.getByLabelText('Hide amounts'));
      expect(screen.getAllByText('\u2022\u2022\u2022\u2022\u2022\u2022').length).toBeGreaterThan(0);

      // Tapping See all routes to Activity tab
      await fireEvent.press(screen.getByText('See all'));
      expect(mockPush).toHaveBeenCalledWith('/(tabs)/activity');
    } finally {
      cleanup();
    }
  });

  it('filters real SQLite transactions by live search and type chips on Transactions screen', async () => {
    const { factory, cleanup } = makeRuntimeFactory();
    try {
      const seededFactory = async () => {
        const rt = await factory();
        rt.seedDemoData();
        return rt;
      };

      const screen = await render(
        <FinanceProvider runtimeFactory={seededFactory}>
          <TransactionsScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('Fresh fruit & bakery')).toBeTruthy();
        expect(screen.getByText('Dinner with family')).toBeTruthy();
      });

      // Live search narrows list accurately (pulls Imtiaz Super Market into view)
      const searchInput = screen.getByLabelText('Search transactions');
      await fireEvent.changeText(searchInput, 'Imtiaz');

      await waitFor(() => {
        expect(screen.getByText('1 entry')).toBeTruthy();
        expect(screen.getByText('Imtiaz Super Market')).toBeTruthy();
        expect(screen.queryByText('Dinner with family')).toBeNull();
      });

      // Clear search and switch to Transfers filter
      await fireEvent.changeText(searchInput, '');
      await fireEvent.press(screen.getByText('Transfers'));

      await waitFor(() => {
        expect(screen.getByText('3 entries')).toBeTruthy();
        expect(screen.getByText('3 transfers excluded from totals')).toBeTruthy();
        expect(screen.getByText('Monthly USD reserve transfer')).toBeTruthy();
      });

      // Tapping a transaction navigates to its detail route
      await fireEvent.press(screen.getByText('Monthly USD reserve transfer'));
      expect(mockPush).toHaveBeenCalledWith(expect.stringMatching(/^\/transaction\/.+/));
    } finally {
      cleanup();
    }
  });
});
